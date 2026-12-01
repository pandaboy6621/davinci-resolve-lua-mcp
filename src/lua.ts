// Everything that turns tool inputs into Lua source: the one string-escaping helper, the request
// file template, and the Lua snippet behind each purpose-built tool. Tool inputs are untrusted
// even though Claude sends them, so every embedded value passes through luaString()/luaInt().
//
// API calls below use the signatures in DaVinciResolveScript.pyi, Blackmagic's shipped
// reference; lists are iterated with `for i = 1, #list`, dicts are read by
// key, every boolean the API returns is checked, and expected failures are returned as
// `{ ok = false, error = "..." }` so the server can turn them into an isError result.

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const SESSION_RE = /^(\*|[A-Za-z0-9-]{1,64})$/;

export type RequestOp = 'run' | 'ping' | 'stop';
export const REQUEST_OPS: readonly RequestOp[] = ['run', 'ping', 'stop'];

export const MARKER_COLORS = [
  'Blue', 'Cyan', 'Green', 'Yellow', 'Red', 'Pink', 'Purple', 'Fuchsia',
  'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream',
] as const; // DaVinciResolveScript.pyi line 7, MarkerColor
export type MarkerColor = (typeof MARKER_COLORS)[number];

export const TRACK_TYPES = ['video', 'audio', 'subtitle'] as const; // .pyi line 9, TrackType
export type TrackType = (typeof TRACK_TYPES)[number];

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A double-quoted Lua 5.1 string literal for `s`. Backslash, quote, CR, LF and TAB get their
 * mnemonic escapes; every other C0 control byte and DEL become `\ddd` (three decimal digits, the
 * only numeric escape Lua 5.1 has); non-ASCII passes through and the request file is written as
 * UTF-8. A lone surrogate is replaced by U+FFFD before encoding.
 */
export function luaString(s: string): string {
  let out = '"';
  const clean = s.replace(LONE_SURROGATE, '�');
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString().padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

export function luaInt(n: number): string {
  if (!Number.isInteger(n)) throw new Error(`luaInt: not an integer: ${String(n)}`);
  return n.toString();
}

export function luaBool(b: boolean): string {
  return b ? 'true' : 'false';
}

/** `{ "a", "b" }` for a list of strings (each through luaString). */
export function luaStringList(items: readonly string[]): string {
  return `{ ${items.map(luaString).join(', ')} }`;
}

/** The smallest long-bracket level (>= 2) whose closing sequence does not occur in `code`. */
export function longBracketLevel(code: string): number {
  let level = 2;
  while (code.includes(`]${'='.repeat(level)}]`)) level += 1;
  return level;
}

/**
 * `[==[\n<code>]==]` with a level `code` cannot close. Lua drops the first newline after the
 * opening bracket, so the emitted newline protects a leading newline in the code itself. Lua also
 * normalises CR/LF pairs inside long strings to LF, which never changes the meaning of Lua code.
 */
export function luaLongBracket(code: string): string {
  const eq = '='.repeat(longBracketLevel(code));
  return `[${eq}[\n${code}]${eq}]`;
}

export interface RequestFields {
  id: string;
  session: string;
  op: RequestOp;
  /** Unix seconds when written. */
  ts: number;
  /** Response cap in KB of JSON, 1..192. */
  maxKb: number;
  code?: string | undefined;
}

/** The text of `next.lua` (protocol v1). Throws on a field the bridge would reject. */
export function formatRequest(f: RequestFields): string {
  if (!ID_RE.test(f.id)) throw new Error(`request id must match ${ID_RE}: ${JSON.stringify(f.id)}`);
  if (!SESSION_RE.test(f.session)) throw new Error(`session must match ${SESSION_RE}: ${JSON.stringify(f.session)}`);
  if (!REQUEST_OPS.includes(f.op)) throw new Error(`unknown op ${String(f.op)}`);
  if (!Number.isInteger(f.ts) || f.ts < 0) throw new Error(`ts must be a non-negative integer: ${String(f.ts)}`);
  if (!Number.isInteger(f.maxKb) || f.maxKb < 1 || f.maxKb > 192) throw new Error(`max_kb must be 1..192: ${String(f.maxKb)}`);
  if (f.op === 'run' && typeof f.code !== 'string') throw new Error('op "run" needs code');
  if (f.op !== 'run' && f.code !== undefined) throw new Error(`op ${JSON.stringify(f.op)} takes no code`);
  const lines = [
    'return {',
    '  v = 1,',
    `  id = ${luaString(f.id)},`,
    `  session = ${luaString(f.session)},`,
    `  op = ${luaString(f.op)},`,
    `  ts = ${luaInt(f.ts)},`,
    `  max_kb = ${luaInt(f.maxKb)},`,
  ];
  if (f.op === 'run') lines.push(`  code = ${luaLongBracket(f.code as string)},`);
  lines.push('}', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Lua snippets behind the purpose-built tools. Each returns a table with `ok`.

const PRELUDE = `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local project = pm:GetCurrentProject()
if not project then return { ok = false, error = "no project is open in Resolve: open one in Resolve or call open_project" } end
local function n(x) return tonumber(x) end
`;

const NEED_TIMELINE = `local tl = project:GetCurrentTimeline()
if not tl then return { ok = false, error = "no current timeline: open one in Resolve or call set_current_timeline" } end
`;

/** resolve_status: product, version, edition, page and project name; no project required. */
export function statusSnippet(): string {
  return `local r = { ok = true, product = resolve:GetProductName(), version = resolve:GetVersionString(),
  is_studio = resolve:IsStudio(), current_page = resolve:GetCurrentPage() }
local pm = resolve:GetProjectManager()
local project = pm and pm:GetCurrentProject()
if project then r.project = project:GetName() end
return r
`;
}

export function projectInfoSnippet(): string {
  return `${PRELUDE}local s = project:GetSettings() or {}
local mp = project:GetMediaPool()
local root = mp and mp:GetRootFolder()
local cur = mp and mp:GetCurrentFolder()
local db = pm:GetCurrentDatabase() or {}
local r = {
  ok = true,
  name = project:GetName(),
  unique_id = project:GetUniqueId(),
  current_page = resolve:GetCurrentPage(),
  database = { DbType = db.DbType, DbName = db.DbName },
  current_folder = cur and cur:GetName() or nil,
  frame_rate = n(s.timelineFrameRate),
  width = n(s.timelineResolutionWidth),
  height = n(s.timelineResolutionHeight),
  timeline_count = project:GetTimelineCount() or 0,
  root_bin = {
    clips = root and #(root:GetClipList() or {}) or 0,
    sub_bins = root and #(root:GetSubFolderList() or {}) or 0,
  },
}
local tl = project:GetCurrentTimeline()
if tl then
  r.current_timeline = { name = tl:GetName(), unique_id = tl:GetUniqueId(), start_timecode = tl:GetStartTimecode(),
    start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame() }
end
return r
`;
}

export function listProjectsSnippet(): string {
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local names = pm:GetProjectListInCurrentFolder() or {}
local attrs = pm:GetProjectAttributesInCurrentFolder() or {}
local current = pm:GetCurrentProject()
local current_name = current and current:GetName() or nil
local projects = {}
for i = 1, #names do
  local a = attrs[names[i]] or {}
  projects[#projects + 1] = { name = names[i], last_modified = a.lastModifiedDate, created = a.creationDate,
    notes = a.notes, collaboration = a.liveCollaborationMode, is_current = (names[i] == current_name) }
end
return { ok = true, folder = pm:GetCurrentFolder(), current = current_name, projects = projects }
`;
}

export function listTimelinesSnippet(): string {
  return `${PRELUDE}local count = project:GetTimelineCount() or 0
local cur = project:GetCurrentTimeline()
local cur_id = cur and cur:GetUniqueId() or nil
local timelines = {}
for i = 1, count do
  local tl = project:GetTimelineByIndex(i)
  if tl then
    local id = tl:GetUniqueId()
    timelines[#timelines + 1] = { index = i, name = tl:GetName(), unique_id = id,
      start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame(),
      video_tracks = tl:GetTrackCount("video"), audio_tracks = tl:GetTrackCount("audio"),
      subtitle_tracks = tl:GetTrackCount("subtitle"), is_current = (id == cur_id) }
  end
end
return { ok = true, current_unique_id = cur_id, timeline_count = count, timelines = timelines }
`;
}

export function listClipsSnippet(segments: readonly string[], offset: number, limit: number): string {
  return `${PRELUDE}local mp = project:GetMediaPool()
local folder = mp and mp:GetRootFolder()
if not folder then return { ok = false, error = "GetRootFolder returned nil" } end
local segments = ${luaStringList(segments)}
local bin_path = ""
for s = 1, #segments do
  local subs = folder:GetSubFolderList() or {}
  local found, names = nil, {}
  for i = 1, #subs do
    local nm = subs[i]:GetName()
    names[#names + 1] = nm
    if nm == segments[s] and not found then found = subs[i] end
  end
  if not found then
    return { ok = false, error = "bin not found: " .. bin_path .. "/" .. segments[s], resolved_path = (bin_path == "" and "/" or bin_path),
      available_bins = names }
  end
  folder = found
  bin_path = bin_path .. "/" .. segments[s]
end
local clips = folder:GetClipList() or {}
local total = #clips
local offset, limit = ${luaInt(offset)}, ${luaInt(limit)}
local out = {}
for i = offset + 1, math.min(total, offset + limit) do
  local c = clips[i]
  local p = c:GetClipProperty() or {}
  out[#out + 1] = { name = p["Clip Name"] or c:GetName(), unique_id = c:GetUniqueId(), file_path = p["File Path"],
    duration = p["Duration"], fps = n(p["FPS"]), resolution = p["Resolution"], type = p["Type"],
    frames = n(p["Frames"]), clip_color = p["Clip Color"] }
end
return { ok = true, bin_path = (bin_path == "" and "/" or bin_path), bin_unique_id = folder:GetUniqueId(),
  total = total, offset = offset, limit = limit, truncated = (offset + #out) < total, clips = out }
`;
}

export function timelineItemsSnippet(trackType: TrackType, index: number, offset: number, limit: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local track_type, index = ${luaString(trackType)}, ${luaInt(index)}
local track_count = tl:GetTrackCount(track_type) or 0
if index > track_count then
  return { ok = false, error = "track " .. track_type .. " " .. index .. " does not exist: the timeline has " .. track_count .. " " .. track_type .. " track(s)",
    track_count = track_count }
end
local items = tl:GetItemListInTrack(track_type, index) or {}
local total = #items
local offset, limit = ${luaInt(offset)}, ${luaInt(limit)}
local out = {}
for i = offset + 1, math.min(total, offset + limit) do
  local it = items[i]
  local rec = { name = it:GetName(), unique_id = it:GetUniqueId(), type = it:GetType(), start = it:GetStart(),
    ["end"] = it:GetEnd(), duration = it:GetDuration(), source_start_frame = it:GetSourceStartFrame(),
    source_end_frame = it:GetSourceEndFrame(), enabled = it:GetClipEnabled() }
  local okm, mpi = pcall(function() return it:GetMediaPoolItem() end)
  if okm and mpi then
    local p = mpi:GetClipProperty() or {}
    rec.file_path = p["File Path"]
    rec.media_pool_item_id = mpi:GetUniqueId()
  end
  out[#out + 1] = rec
end
return { ok = true, timeline = tl:GetName(), timeline_unique_id = tl:GetUniqueId(), track_type = track_type,
  track_index = index, track_name = tl:GetTrackName(track_type, index), track_count = track_count, total = total,
  offset = offset, limit = limit, truncated = (offset + #out) < total, items = out }
`;
}

export function addMarkerSnippet(frame: number, color: MarkerColor, name: string, note: string, duration: number): string {
  return `${PRELUDE}${NEED_TIMELINE}local frame = ${luaInt(frame)}
local ok = tl:AddMarker(frame, ${luaString(color)}, ${luaString(name)}, ${luaString(note)}, ${luaInt(duration)})
if not ok then
  return { ok = false, error = "AddMarker returned false: the frame is occupied by another marker or lies outside the timeline (frames are relative to the timeline start)",
    frame = frame }
end
local markers = tl:GetMarkers() or {}
return { ok = true, timeline = tl:GetName(), timeline_unique_id = tl:GetUniqueId(), frame = frame, marker = markers[frame] }
`;
}

export function deleteMarkersSnippet(color: MarkerColor | 'All'): string {
  return `${PRELUDE}${NEED_TIMELINE}local color = ${luaString(color)}
local function count_markers()
  local t = tl:GetMarkers() or {}
  local total, matching = 0, 0
  for _, m in pairs(t) do
    if type(m) == "table" then
      total = total + 1
      if color == "All" or m.color == color then matching = matching + 1 end
    end
  end
  return total, matching
end
local before_total, matching = count_markers()
local ok = tl:DeleteMarkersByColor(color)
if not ok then return { ok = false, error = "DeleteMarkersByColor returned false", color = color, matching = matching } end
local after_total = count_markers()
return { ok = true, timeline = tl:GetName(), color = color, deleted = before_total - after_total, remaining = after_total }
`;
}

export function setCurrentTimelineSnippet(name: string): string {
  return `${PRELUDE}local name = ${luaString(name)}
local count = project:GetTimelineCount() or 0
local known = {}
for i = 1, count do
  local tl = project:GetTimelineByIndex(i)
  if tl then
    local nm = tl:GetName()
    known[#known + 1] = nm
    if nm == name then
      if not project:SetCurrentTimeline(tl) then return { ok = false, error = "SetCurrentTimeline returned false for " .. nm } end
      return { ok = true, name = nm, unique_id = tl:GetUniqueId(), index = i }
    end
  end
end
return { ok = false, error = "unknown timeline: " .. name, known_timelines = known }
`;
}

export function openProjectSnippet(name: string, saveCurrent: boolean): string {
  return `local pm = resolve:GetProjectManager()
if not pm then return { ok = false, error = "GetProjectManager returned nil: Resolve may still be starting" } end
local name = ${luaString(name)}
local names = pm:GetProjectListInCurrentFolder() or {}
local found = false
for i = 1, #names do if names[i] == name then found = true end end
if not found then return { ok = false, error = "unknown project: " .. name, folder = pm:GetCurrentFolder(), known_projects = names } end
local current = pm:GetCurrentProject()
local previous = current and current:GetName() or nil
if previous == name then
  return { ok = true, name = previous, unique_id = current:GetUniqueId(), already_open = true, saved_previous = false }
end
local saved = false
if current and ${luaBool(saveCurrent)} then
  if not pm:SaveProject() then
    return { ok = false, error = "SaveProject returned false: save the current project in Resolve, or call again with save_current=false" }
  end
  saved = true
end
local p = pm:LoadProject(name)
if not p then return { ok = false, error = "LoadProject returned nil for " .. name, previous = previous, saved_previous = saved } end
return { ok = true, name = p:GetName(), unique_id = p:GetUniqueId(), previous = previous, saved_previous = saved, already_open = false }
`;
}

export function renderSnippet(preset: string | undefined, outputDir: string, filename: string): string {
  const presetBlock = preset === undefined ? '' : `local preset = ${luaString(preset)}
local presets = project:GetRenderPresetList() or {}
local found = false
for i = 1, #presets do if presets[i] == preset then found = true end end
if not found then return { ok = false, error = "unknown render preset: " .. preset, presets = presets } end
if not project:LoadRenderPreset(preset) then return { ok = false, error = "LoadRenderPreset returned false for " .. preset } end
`;
  return `${PRELUDE}${NEED_TIMELINE}${presetBlock}if not project:SetRenderSettings({ TargetDir = ${luaString(outputDir)}, CustomName = ${luaString(filename)} }) then
  return { ok = false, error = "SetRenderSettings returned false: Resolve rejected TargetDir or CustomName" }
end
local job_id = project:AddRenderJob()
if type(job_id) ~= "string" or #job_id == 0 then
  return { ok = false, error = "AddRenderJob returned no job id: check that the Deliver page has a valid render setup for this timeline" }
end
if not project:StartRendering({ job_id }, false) then
  return { ok = false, error = "StartRendering returned false; the job stays queued", job_id = job_id }
end
local jobs = project:GetRenderJobList() or {}
local job = nil
for i = 1, #jobs do if jobs[i].JobId == job_id then job = jobs[i] end end
return { ok = true, timeline = tl:GetName(), job_id = job_id, job = job,
  format_codec = project:GetCurrentRenderFormatAndCodec(), rendering_in_progress = project:IsRenderingInProgress() }
`;
}

export function renderStatusSnippet(jobId: string): string {
  return `${PRELUDE}local job_id = ${luaString(jobId)}
local st = project:GetRenderJobStatus(job_id)
if type(st) ~= "table" or st.JobStatus == nil then
  local jobs = project:GetRenderJobList() or {}
  local ids = {}
  for i = 1, #jobs do ids[#ids + 1] = jobs[i].JobId end
  return { ok = false, error = "unknown render job: " .. job_id, known_job_ids = ids }
end
return { ok = true, job_id = job_id, status = st, rendering_in_progress = project:IsRenderingInProgress() }
`;
}

// ---------------------------------------------------------------------------------------------
// Editing snippets (fork additions): import, timeline creation, append, item properties, delete,
// save. They share three helpers: bin lookup (optionally creating bins), clip lookup by unique id
// across the whole Media Pool, and timeline-item lookup by unique id on the current timeline.

export const CLIP_COLORS = [
  'Orange', 'Apricot', 'Yellow', 'Lime', 'Olive', 'Green', 'Teal', 'Navy',
  'Blue', 'Purple', 'Violet', 'Pink', 'Tan', 'Beige', 'Brown', 'Chocolate',
] as const; // .pyi ClipColor
export type ClipColor = (typeof CLIP_COLORS)[number];

/** Numeric TimelineItemProperties keys the set tool accepts (.pyi TimelineItemProperties). */
export const ITEM_NUMBER_PROPS = [
  'Pan', 'Tilt', 'ZoomX', 'ZoomY', 'RotationAngle', 'AnchorPointX', 'AnchorPointY', 'Pitch', 'Yaw',
  'CropLeft', 'CropRight', 'CropTop', 'CropBottom', 'CropSoftness', 'Opacity', 'Distortion',
  'AudioVolume', 'AudioPan',
] as const;
/** Boolean TimelineItemProperties keys the set tool accepts. */
export const ITEM_BOOL_PROPS = ['ZoomGang', 'FlipX', 'FlipY', 'CropRetain', 'TransformEnabled', 'CroppingEnabled', 'CompositeEnabled', 'AudioVolumeEnabled', 'AudioPanEnabled'] as const;
export type ItemProps = Partial<Record<(typeof ITEM_NUMBER_PROPS)[number], number> & Record<(typeof ITEM_BOOL_PROPS)[number], boolean>>;

/** A Lua number literal for a finite JS number (luaInt for integers). */
export function luaNumber(x: number): string {
  if (!Number.isFinite(x)) throw new Error(`luaNumber: not finite: ${String(x)}`);
  return Number.isInteger(x) ? luaInt(x) : x.toString();
}

const MEDIA_POOL = `local mp = project:GetMediaPool()
if not mp then return { ok = false, error = "GetMediaPool returned nil" } end
`;

const CLIP_SUMMARY = `local function clip_summary(c)
  local p = c:GetClipProperty() or {}
  return { name = p["Clip Name"] or c:GetName(), unique_id = c:GetUniqueId(), file_path = p["File Path"],
    duration = p["Duration"], fps = n(p["FPS"]), frames = n(p["Frames"]), type = p["Type"], resolution = p["Resolution"] }
end
`;

const ITEM_SUMMARY = `local function item_summary(it)
  local tt, ti = nil, nil
  local okt, a, b = pcall(function() return it:GetTrackTypeAndIndex() end)
  if okt and type(a) == "table" then tt, ti = a[1], a[2] elseif okt then tt, ti = a, b end
  local base = tl:GetStartFrame() or 0
  return { name = it:GetName(), unique_id = it:GetUniqueId(), track_type = tt, track_index = ti,
    start = it:GetStart(), ["end"] = it:GetEnd(), duration = it:GetDuration(),
    record_frame = (it:GetStart() or base) - base, enabled = it:GetClipEnabled() }
end
`;

/** find_bin(segments, create) -> folder, path, created | nil, error, available_bins. Needs `mp`. */
const FIND_BIN = `local function find_bin(segments, create)
  local folder = mp:GetRootFolder()
  if not folder then return nil, "GetRootFolder returned nil" end
  local path, created = "", {}
  for s = 1, #segments do
    local subs = folder:GetSubFolderList() or {}
    local found, names = nil, {}
    for i = 1, #subs do
      local nm = subs[i]:GetName()
      names[#names + 1] = nm
      if nm == segments[s] and not found then found = subs[i] end
    end
    if not found then
      if not create then return nil, "bin not found: " .. path .. "/" .. segments[s], names end
      found = mp:AddSubFolder(folder, segments[s])
      if not found then return nil, "AddSubFolder returned nil for " .. path .. "/" .. segments[s] end
      created[#created + 1] = path .. "/" .. segments[s]
    end
    folder = found
    path = path .. "/" .. segments[s]
  end
  return folder, (path == "" and "/" or path), created
end
`;

/** find_clips(ids) -> map id -> MediaPoolItem, missing ids. Walks every bin (depth cap 32). Needs `mp`. */
const FIND_CLIPS = `local function find_clips(ids)
  local want, left = {}, 0
  for i = 1, #ids do if want[ids[i]] == nil then want[ids[i]] = false; left = left + 1 end end
  local function walk(folder, depth)
    if left == 0 or depth > 32 or not folder then return end
    local clips = folder:GetClipList() or {}
    for i = 1, #clips do
      local id = clips[i]:GetUniqueId()
      if want[id] == false then want[id] = clips[i]; left = left - 1 end
    end
    local subs = folder:GetSubFolderList() or {}
    for i = 1, #subs do walk(subs[i], depth + 1) end
  end
  walk(mp:GetRootFolder(), 0)
  local missing = {}
  for i = 1, #ids do if not want[ids[i]] then missing[#missing + 1] = ids[i] end end
  return want, missing
end
`;

/** find_items(ids) -> map id -> TimelineItem, missing ids, on the current timeline `tl`. */
const FIND_ITEMS = `local function find_items(ids)
  local want, left = {}, 0
  for i = 1, #ids do if want[ids[i]] == nil then want[ids[i]] = false; left = left + 1 end end
  local kinds = { "video", "audio", "subtitle" }
  for k = 1, #kinds do
    local count = tl:GetTrackCount(kinds[k]) or 0
    for t = 1, count do
      if left == 0 then break end
      local items = tl:GetItemListInTrack(kinds[k], t) or {}
      for i = 1, #items do
        local id = items[i]:GetUniqueId()
        if want[id] == false then want[id] = items[i]; left = left - 1 end
      end
    end
  end
  local missing = {}
  for i = 1, #ids do if not want[ids[i]] then missing[#missing + 1] = ids[i] end end
  return want, missing
end
`;

export function importMediaSnippet(paths: readonly string[], binSegments: readonly string[], createBins: boolean): string {
  return `${PRELUDE}${MEDIA_POOL}${FIND_BIN}${CLIP_SUMMARY}local paths = ${luaStringList(paths)}
local prev = mp:GetCurrentFolder()
local folder, bin_path, created = find_bin(${luaStringList(binSegments)}, ${luaBool(createBins)})
if not folder then
  if prev then mp:SetCurrentFolder(prev) end
  return { ok = false, error = bin_path .. " (pass create_bins=true to create it)", available_bins = created }
end
if not mp:SetCurrentFolder(folder) then return { ok = false, error = "SetCurrentFolder returned false for " .. bin_path } end
local infos = {}
for i = 1, #paths do infos[i] = { FilePath = paths[i] } end
local okc, items = pcall(function() return mp:ImportMedia(infos) end)
if not okc or type(items) ~= "table" or #items == 0 then
  -- Older builds take a plain list of path strings.
  local okp, items2 = pcall(function() return mp:ImportMedia(paths) end)
  items = (okp and type(items2) == "table") and items2 or {}
end
if prev then mp:SetCurrentFolder(prev) end
if #items == 0 then
  return { ok = false, error = "ImportMedia imported nothing: check that the files exist, are a format Resolve reads, and are not already in this bin", bin_path = bin_path, created_bins = created }
end
local out = {}
for i = 1, #items do out[#out + 1] = clip_summary(items[i]) end
return { ok = true, bin_path = bin_path, created_bins = created, requested = #paths, imported = #out, clips = out }
`;
}

export function createTimelineSnippet(name: string, clipIds: readonly string[], binSegments: readonly string[], createBins: boolean): string {
  return `${PRELUDE}${MEDIA_POOL}${FIND_BIN}${FIND_CLIPS}local name = ${luaString(name)}
local clip_ids = ${luaStringList(clipIds)}
local count = project:GetTimelineCount() or 0
for i = 1, count do
  local t = project:GetTimelineByIndex(i)
  if t and t:GetName() == name then return { ok = false, error = "a timeline named " .. name .. " already exists; pick another name or call set_current_timeline" } end
end
local found, missing = find_clips(clip_ids)
if #missing > 0 then return { ok = false, error = "unknown Media Pool clip id(s); use list_media_pool_clips or import_media for ids", missing_clip_ids = missing } end
local prev = mp:GetCurrentFolder()
local folder, bin_path, created = find_bin(${luaStringList(binSegments)}, ${luaBool(createBins)})
if not folder then
  if prev then mp:SetCurrentFolder(prev) end
  return { ok = false, error = bin_path .. " (pass create_bins=true to create it)", available_bins = created }
end
mp:SetCurrentFolder(folder)
local tl
if #clip_ids == 0 then
  tl = mp:CreateEmptyTimeline(name)
else
  local infos = {}
  for i = 1, #clip_ids do infos[i] = { mediaPoolItem = found[clip_ids[i]] } end
  tl = mp:CreateTimelineFromClips(name, infos)
end
if prev then mp:SetCurrentFolder(prev) end
if not tl then return { ok = false, error = "Resolve did not create the timeline", bin_path = bin_path } end
project:SetCurrentTimeline(tl)
return { ok = true, name = tl:GetName(), unique_id = tl:GetUniqueId(), bin_path = bin_path, created_bins = created,
  start_frame = tl:GetStartFrame(), end_frame = tl:GetEndFrame(), start_timecode = tl:GetStartTimecode(),
  video_tracks = tl:GetTrackCount("video"), audio_tracks = tl:GetTrackCount("audio"), clip_count = #clip_ids }
`;
}

export interface AppendEntry {
  clip_id: string;
  start_frame?: number | undefined;
  end_frame?: number | undefined;
  track_index?: number | undefined;
  record_frame?: number | undefined;
  media?: 'both' | 'video' | 'audio' | undefined;
}

export function appendClipsSnippet(entries: readonly AppendEntry[]): string {
  const rows = entries.map((e) => {
    const f = [`id = ${luaString(e.clip_id)}`];
    if (e.start_frame !== undefined) f.push(`startFrame = ${luaInt(e.start_frame)}`);
    if (e.end_frame !== undefined) f.push(`endFrame = ${luaInt(e.end_frame)}`);
    if (e.track_index !== undefined) f.push(`trackIndex = ${luaInt(e.track_index)}`);
    if (e.record_frame !== undefined) f.push(`recordFrame = ${luaInt(e.record_frame)}`);
    if (e.media === 'video') f.push('mediaType = 1');
    else if (e.media === 'audio') f.push('mediaType = 2');
    return `  { ${f.join(', ')} },`;
  });
  return `${PRELUDE}${NEED_TIMELINE}${MEDIA_POOL}${FIND_CLIPS}${ITEM_SUMMARY}local entries = {
${rows.join('\n')}
}
local ids = {}
for i = 1, #entries do ids[i] = entries[i].id end
local found, missing = find_clips(ids)
if #missing > 0 then return { ok = false, error = "unknown Media Pool clip id(s); use list_media_pool_clips or import_media for ids", missing_clip_ids = missing } end
local base = tl:GetStartFrame() or 0
local infos = {}
for i = 1, #entries do
  local e = entries[i]
  local info = { mediaPoolItem = found[e.id] }
  if e.startFrame then info.startFrame = e.startFrame end
  if e.endFrame then info.endFrame = e.endFrame end
  if e.trackIndex then info.trackIndex = e.trackIndex end
  if e.recordFrame then info.recordFrame = base + e.recordFrame end
  if e.mediaType then info.mediaType = e.mediaType end
  infos[i] = info
end
local items = mp:AppendToTimeline(infos) or {}
if #items == 0 then
  return { ok = false, error = "AppendToTimeline appended nothing: check the source frame range lies inside the clip, the track exists, and the record position is free" }
end
local out = {}
for i = 1, #items do out[#out + 1] = item_summary(items[i]) end
return { ok = true, timeline = tl:GetName(), requested = #entries, appended = #out, items = out, timeline_end_frame = tl:GetEndFrame() }
`;
}

export interface ItemUpdate {
  properties?: ItemProps | undefined;
  name?: string | undefined;
  clip_color?: ClipColor | 'None' | undefined;
  enabled?: boolean | undefined;
  fade_in?: number | undefined;
  fade_out?: number | undefined;
}

export function setItemSnippet(itemId: string, u: ItemUpdate): string {
  const props = Object.entries(u.properties ?? {}).filter(([, v]) => v !== undefined);
  for (const [k] of props) {
    if (!(ITEM_NUMBER_PROPS as readonly string[]).includes(k) && !(ITEM_BOOL_PROPS as readonly string[]).includes(k)) throw new Error(`setItemSnippet: unknown property ${k}`);
  }
  const propLines = props.map(([k, v]) => `  ${k} = ${typeof v === 'boolean' ? luaBool(v) : luaNumber(v as number)},`).join('\n');
  const steps: string[] = [];
  if (props.length > 0) {
    steps.push(`local props = {
${propLines}
}
-- pcall covers a build without SetProperties too (a missing method raises on API userdata).
local okp, res = pcall(function() return it:SetProperties(props) end)
if not okp or not res then
  -- Fallback for builds without SetProperties: one key at a time through the older SetProperty.
  res = true
  for k, v in pairs(props) do
    local ok1, r1 = pcall(function() return it:SetProperty(k, v) end)
    if not ok1 or not r1 then res = false; failed[#failed + 1] = "property " .. k end
  end
end
local after = {}
local okg, all = pcall(function() return it:GetProperties() end)
for k, _ in pairs(props) do
  if okg and type(all) == "table" then after[k] = all[k] else
    local ok2, v2 = pcall(function() return it:GetProperty(k) end)
    if ok2 then after[k] = v2 end
  end
end
applied.properties = after`);
  }
  if (u.name !== undefined) steps.push(`if it:SetName(${luaString(u.name)}) then applied.name = it:GetName() else failed[#failed + 1] = "name" end`);
  if (u.clip_color !== undefined) {
    steps.push(u.clip_color === 'None'
      ? `if it:ClearClipColor() then applied.clip_color = "" else failed[#failed + 1] = "clip_color" end`
      : `if it:SetClipColor(${luaString(u.clip_color)}) then applied.clip_color = it:GetClipColor() else failed[#failed + 1] = "clip_color" end`);
  }
  if (u.enabled !== undefined) steps.push(`if it:SetClipEnabled(${luaBool(u.enabled)}) then applied.enabled = it:GetClipEnabled() else failed[#failed + 1] = "enabled" end`);
  if (u.fade_in !== undefined || u.fade_out !== undefined) {
    const f: string[] = [];
    if (u.fade_in !== undefined) f.push(`FadeIn = ${luaInt(u.fade_in)}`);
    if (u.fade_out !== undefined) f.push(`FadeOut = ${luaInt(u.fade_out)}`);
    steps.push(`local okf, rf = pcall(function() return it:SetFades({ ${f.join(', ')} }) end)
if okf and rf then
  local okg2, fades = pcall(function() return it:GetFades() end)
  applied.fades = okg2 and fades or true
else failed[#failed + 1] = "fades" end`);
  }
  return `${PRELUDE}${NEED_TIMELINE}${FIND_ITEMS}local item_id = ${luaString(itemId)}
local found, missing = find_items({ item_id })
if #missing > 0 then return { ok = false, error = "no item with unique id " .. item_id .. " on the current timeline; use get_timeline_items for ids" } end
local it = found[item_id]
local applied, failed = {}, {}
${steps.join('\n')}
if #failed > 0 then return { ok = false, error = "Resolve rejected: " .. table.concat(failed, ", "), item_id = item_id, applied = applied, failed = failed } end
return { ok = true, timeline = tl:GetName(), item_id = item_id, item_name = it:GetName(), applied = applied }
`;
}

export function deleteItemsSnippet(itemIds: readonly string[], ripple: boolean): string {
  return `${PRELUDE}${NEED_TIMELINE}${FIND_ITEMS}local ids = ${luaStringList(itemIds)}
local found, missing = find_items(ids)
if #missing > 0 then return { ok = false, error = "no item with these unique id(s) on the current timeline; nothing was deleted", missing_item_ids = missing } end
local list, names = {}, {}
for i = 1, #ids do list[#list + 1] = found[ids[i]]; names[#names + 1] = found[ids[i]]:GetName() end
if not tl:DeleteClips(list, ${luaBool(ripple)}) then return { ok = false, error = "DeleteClips returned false" } end
return { ok = true, timeline = tl:GetName(), deleted = #list, deleted_names = names, ripple = ${luaBool(ripple)}, timeline_end_frame = tl:GetEndFrame() }
`;
}

export function saveProjectSnippet(): string {
  return `${PRELUDE}if not pm:SaveProject() then return { ok = false, error = "SaveProject returned false" } end
return { ok = true, name = project:GetName(), unique_id = project:GetUniqueId() }
`;
}

/** Every snippet with representative arguments, for the syntax-check test. */
export function allSnippetSamples(): Record<string, string> {
  return {
    status: statusSnippet(),
    projectInfo: projectInfoSnippet(),
    listProjects: listProjectsSnippet(),
    listTimelines: listTimelinesSnippet(),
    listClips: listClipsSnippet(['Bin "one"', 'sub]]bin'], 0, 50),
    listClipsRoot: listClipsSnippet([], 10, 5),
    timelineItems: timelineItemsSnippet('video', 1, 0, 100),
    addMarker: addMarkerSnippet(0, 'Blue', 'name "q"\n', 'note\\', 1),
    deleteMarkers: deleteMarkersSnippet('All'),
    deleteMarkersColor: deleteMarkersSnippet('Red'),
    setCurrentTimeline: setCurrentTimelineSnippet('Timeline 1'),
    openProject: openProjectSnippet('My "Project"', true),
    openProjectNoSave: openProjectSnippet('p', false),
    render: renderSnippet('H.264 Master', '/Users/x/out dir', 'file "name"'),
    renderNoPreset: renderSnippet(undefined, '/tmp', 'f'),
    renderStatus: renderStatusSnippet('abc-123'),
    importMedia: importMediaSnippet(['/Users/x/a "b".mov', '/Users/x/c]]d.wav'], ['Footage', 'Day 1'], true),
    importMediaRoot: importMediaSnippet(['/tmp/a.mov'], [], false),
    createTimeline: createTimelineSnippet('Cut "1"', ['id-1', 'id-2'], [], false),
    createTimelineEmpty: createTimelineSnippet('Empty', [], ['Timelines'], true),
    appendClips: appendClipsSnippet([{ clip_id: 'a' }, { clip_id: 'b', start_frame: 0, end_frame: 48, track_index: 2, record_frame: 100, media: 'video' }]),
    setItem: setItemSnippet('item-1', { properties: { ZoomX: 1.25, ZoomY: 1.25, Opacity: 80, FlipX: true }, name: 'n "q"', clip_color: 'Teal', enabled: false, fade_in: 12, fade_out: 24 }),
    setItemClearColor: setItemSnippet('item-2', { clip_color: 'None' }),
    deleteItems: deleteItemsSnippet(['i1', 'i2'], true),
    saveProject: saveProjectSnippet(),
  };
}

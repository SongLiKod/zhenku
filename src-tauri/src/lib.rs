use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use md5::Digest as _;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::State;

#[derive(Default)]
struct DesktopState {
    ffmpeg: Mutex<Option<PathBuf>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    platform: String,
    arch: String,
    app_version: String,
    ffmpeg_found: bool,
    ffmpeg_path: Option<String>,
    ffmpeg_version: Option<String>,
}

#[cfg(target_os = "android")]
fn android_ffmpeg_call(command: Option<&str>) -> Result<String, String> {
    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    fn clear_exception(env: &mut JNIEnv, fallback: &str) -> String {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
            return format!("{fallback}（JNI 异常，详见 logcat）");
        }
        fallback.to_string()
    }

    let context = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
        .map_err(|error| error.to_string())?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| error.to_string())?;

    // 通过 Application Context 的 ClassLoader 加载桥接类，避免 FindClass 在
    // Rust 线程上找不到 App 类。
    let context_object = unsafe { JObject::from_raw(context.context().cast()) };
    let class = env
        .call_method(
            &context_object,
            "getClassLoader",
            "()Ljava/lang/ClassLoader;",
            &[],
        )
        .and_then(|value| value.l())
        .ok()
        .and_then(|loader| {
            let name = env.new_string("com.zhenku.desktop.FFmpegBridge").ok()?;
            env.call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&name)],
            )
            .and_then(|value| value.l())
            .ok()
        })
        .map(JClass::from)
        .or_else(|| {
            let _ = env.exception_clear();
            env.find_class("com/zhenku/desktop/FFmpegBridge").ok()
        })
        .ok_or_else(|| clear_exception(&mut env, "找不到 FFmpegBridge 类"))?;

    let result = if let Some(command) = command {
        let jcommand = env
            .new_string(command)
            .map_err(|error| clear_exception(&mut env, &error.to_string()))?;
        env.call_static_method(
            class,
            "execute",
            "(Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&jcommand)],
        )
    } else {
        env.call_static_method(class, "version", "()Ljava/lang/String;", &[])
    }
    .map_err(|error| clear_exception(&mut env, &error.to_string()))?;

    let object = result
        .l()
        .map_err(|error| clear_exception(&mut env, &error.to_string()))?;
    if object.is_null() {
        return Ok(String::new());
    }
    let text: String = env
        .get_string(&JString::from(object))
        .map_err(|error| clear_exception(&mut env, &error.to_string()))?
        .into();
    Ok(text)
}

fn probe_ffmpeg_path(candidate: &Path) -> Option<String> {
    let mut command = Command::new(candidate);
    command.arg("-version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .next()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
}

fn resolved_ffmpeg(configured: Option<PathBuf>) -> (bool, Option<String>, Option<String>) {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(path) = configured {
        candidates.push(path);
    }
    if let Ok(path) = std::env::var("ZHENKU_FFMPEG") {
        if !path.trim().is_empty() {
            candidates.push(PathBuf::from(path));
        }
    }
    candidates.push(PathBuf::from("ffmpeg"));

    for candidate in candidates {
        if let Some(version) = probe_ffmpeg_path(&candidate) {
            let display = candidate.to_string_lossy().to_string();
            return (true, Some(display), Some(version));
        }
    }
    (false, None, None)
}

fn build_info(configured: Option<PathBuf>) -> DesktopInfo {
    let (found, path, version) = resolved_ffmpeg(configured);
    DesktopInfo {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        ffmpeg_found: found,
        ffmpeg_path: path,
        ffmpeg_version: version,
    }
}

fn configured_ffmpeg(state: &DesktopState) -> Option<PathBuf> {
    state
        .ffmpeg
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

#[tauri::command]
fn desktop_info(state: State<'_, DesktopState>) -> DesktopInfo {
    #[cfg(target_os = "android")]
    {
        let _ = &state;
        let version = android_ffmpeg_call(None).unwrap_or_else(|error| error);
        let found = !version.is_empty()
            && !version.starts_with("FFmpegKit 不可用")
            && !version.starts_with("FFmpegKit 执行异常");
        return DesktopInfo {
            platform: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            ffmpeg_found: found,
            ffmpeg_path: Some("FFmpegKit".to_string()),
            ffmpeg_version: Some(version),
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        build_info(configured_ffmpeg(&state))
    }
}

#[tauri::command]
async fn pick_ffmpeg(state: State<'_, DesktopState>) -> Result<Option<DesktopInfo>, String> {
    #[cfg(desktop)]
    {
        let picked = tauri::async_runtime::spawn_blocking(|| {
            rfd::FileDialog::new()
                .add_filter("FFmpeg executable", &["exe"])
                .set_title("选择本机 ffmpeg.exe")
                .pick_file()
        })
        .await
        .map_err(|error| error.to_string())?;

        if let Some(path) = picked {
            if probe_ffmpeg_path(&path).is_none() {
                return Ok(Some(DesktopInfo {
                    platform: std::env::consts::OS.to_string(),
                    arch: std::env::consts::ARCH.to_string(),
                    app_version: env!("CARGO_PKG_VERSION").to_string(),
                    ffmpeg_found: false,
                    ffmpeg_path: Some(path.to_string_lossy().to_string()),
                    ffmpeg_version: None,
                }));
            }
            if let Ok(mut guard) = state.ffmpeg.lock() {
                *guard = Some(path);
            }
        }
        return Ok(Some(build_info(configured_ffmpeg(&state))));
    }
    #[cfg(not(desktop))]
    {
        let _ = state;
        Err("本机 FFmpeg 选择仅桌面端支持；移动端可使用原生移动编解码或后续接入 FFmpegKit".to_string())
    }
}

#[tauri::command]
fn md5_hex_base64(input: String) -> Result<String, String> {
    let bytes = BASE64.decode(input).map_err(|error| error.to_string())?;
    let mut hasher = md5::Md5::new();
    hasher.update(bytes);
    Ok(format!("{:x}", hasher.finalize()))
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamSegment {
    start: u64,
    end: u64,
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamSpec {
    size: u64,
    content_type: String,
    segments: Vec<StreamSegment>,
}

static STREAMS: OnceLock<Mutex<HashMap<String, Arc<StreamSpec>>>> = OnceLock::new();
static STREAM_PORT: OnceLock<u16> = OnceLock::new();
static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn shared_http_client() -> Result<reqwest::Client, String> {
    if let Some(client) = HTTP_CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|error| error.to_string())?;
    let _ = HTTP_CLIENT.set(client.clone());
    Ok(client)
}

fn stream_map() -> &'static Mutex<HashMap<String, Arc<StreamSpec>>> {
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_byte_range(header: Option<&str>, size: u64) -> Option<(u64, u64, bool)> {
    if size == 0 {
        return None;
    }
    let Some(header) = header else {
        return Some((0, size - 1, false));
    };
    let value = header.trim().strip_prefix("bytes=")?;
    let (left, right) = value.split_once('-')?;
    let (start, end) = if left.is_empty() {
        let suffix = right.parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start = left.parse::<u64>().ok()?;
        let end = if right.is_empty() {
            size - 1
        } else {
            right.parse::<u64>().ok()?.min(size - 1)
        };
        (start, end)
    };
    if start > end || start >= size {
        return None;
    }
    Some((start, end, true))
}

fn stream_http_header(name: &str, value: &str) -> Option<tiny_http::Header> {
    tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes()).ok()
}

fn stream_headers(content_type: &str, content_range: Option<&str>) -> Vec<tiny_http::Header> {
    let mut headers = Vec::new();
    let mut values = vec![
        ("Content-Type", content_type.to_string()),
        ("Accept-Ranges", "bytes".to_string()),
        ("Cache-Control", "no-store".to_string()),
        ("Access-Control-Allow-Origin", "*".to_string()),
    ];
    if let Some(range) = content_range {
        values.push(("Content-Range", range.to_string()));
    }
    for (name, value) in values {
        if let Some(header) = stream_http_header(name, &value) {
            headers.push(header);
        }
    }
    headers
}

/// 按需读取上游数据的 Reader：后台线程拉取分片，主线程边收边发给播放器。
struct ChannelReader {
    rx: std::sync::mpsc::Receiver<Result<Vec<u8>, String>>,
    buffer: Vec<u8>,
    offset: usize,
}

impl std::io::Read for ChannelReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.offset < self.buffer.len() {
                let count = (self.buffer.len() - self.offset).min(out.len());
                out[..count].copy_from_slice(&self.buffer[self.offset..self.offset + count]);
                self.offset += count;
                return Ok(count);
            }
            match self.rx.recv() {
                Ok(Ok(chunk)) => {
                    self.buffer = chunk;
                    self.offset = 0;
                }
                Ok(Err(message)) => {
                    return Err(std::io::Error::new(std::io::ErrorKind::Other, message));
                }
                Err(_) => return Ok(0),
            }
        }
    }
}

fn spawn_upstream_stream(
    client: reqwest::blocking::Client,
    segments: Vec<StreamSegment>,
    start: u64,
    end: u64,
) -> std::sync::mpsc::Receiver<Result<Vec<u8>, String>> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(8);
    std::thread::spawn(move || {
        for segment in segments
            .iter()
            .filter(|segment| segment.end > start && segment.start <= end)
        {
            let slice_start = start.max(segment.start);
            let slice_end_exclusive = (end + 1).min(segment.end);
            if slice_end_exclusive <= slice_start {
                continue;
            }
            let mut upstream = client.get(&segment.url).header(
                "Range",
                format!(
                    "bytes={}-{}",
                    slice_start - segment.start,
                    slice_end_exclusive - segment.start - 1
                ),
            );
            for (name, value) in &segment.headers {
                if !name.eq_ignore_ascii_case("range") && !name.eq_ignore_ascii_case("host") {
                    upstream = upstream.header(name.as_str(), value.as_str());
                }
            }
            let mut response = match upstream.send() {
                Ok(response) => response,
                Err(error) => {
                    let _ = tx.send(Err(error.to_string()));
                    return;
                }
            };
            let status = response.status();
            if !status.is_success() {
                let _ = tx.send(Err(format!("upstream HTTP {}", status)));
                return;
            }
            let mut skip_left = if status == reqwest::StatusCode::PARTIAL_CONTENT {
                0usize
            } else {
                (slice_start - segment.start) as usize
            };
            let limit = (slice_end_exclusive - slice_start) as usize;
            let mut produced = 0usize;
            let mut buffer = vec![0u8; 64 * 1024];
            while produced < limit {
                match response.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        let mut chunk: &[u8] = &buffer[..count];
                        if skip_left > 0 {
                            let skipped = skip_left.min(chunk.len());
                            skip_left -= skipped;
                            chunk = &chunk[skipped..];
                        }
                        if chunk.is_empty() {
                            continue;
                        }
                        let take = (limit - produced).min(chunk.len());
                        if take > 0 {
                            produced += take;
                            if tx.send(Ok(chunk[..take].to_vec())).is_err() {
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        let _ = tx.send(Err(error.to_string()));
                        return;
                    }
                }
            }
        }
    });
    rx
}

fn handle_stream_http(request: tiny_http::Request) {
    if request.url().starts_with("/lazystream/") {
        handle_lazy_stream_http(request);
        return;
    }
    let url = request.url().to_string();
    let id = url
        .trim_start_matches("/stream/")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();
    let spec = stream_map()
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());
    let Some(spec) = spec else {
        let _ = request.respond(tiny_http::Response::from_string("stream not found").with_status_code(404));
        return;
    };

    let range_header = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Range"))
        .map(|header| header.value.as_str().to_string());
    let Some((start, end, partial)) = parse_byte_range(range_header.as_deref(), spec.size) else {
        let _ = request.respond(
            tiny_http::Response::from_string("range not satisfiable")
                .with_status_code(416)
                .with_header(stream_http_header("Content-Range", &format!("bytes */{}", spec.size)).unwrap()),
        );
        return;
    };
    let content_range = format!("bytes {}-{}/{}", start, end, spec.size);
    let body_length = (end - start + 1) as usize;
    let status = if partial { 206 } else { 200 };

    if request.method() == &tiny_http::Method::Head {
        let headers = stream_headers(&spec.content_type, if partial { Some(&content_range) } else { None });
        let response = tiny_http::Response::new(tiny_http::StatusCode(status), headers, std::io::empty(), Some(body_length), None);
        let _ = request.respond(response);
        return;
    }

    let client = match reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            let _ = request.respond(tiny_http::Response::from_string(error.to_string()).with_status_code(502));
            return;
        }
    };

    let rx = spawn_upstream_stream(client, spec.segments.clone(), start, end);
    let reader = ChannelReader {
        rx,
        buffer: Vec::new(),
        offset: 0,
    };
    let headers = stream_headers(&spec.content_type, if partial { Some(&content_range) } else { None });
    let response = tiny_http::Response::new(tiny_http::StatusCode(status), headers, reader, Some(body_length), None);
    let _ = request.respond(response);
}

fn ensure_stream_server() -> u16 {
    if let Some(port) = STREAM_PORT.get() {
        return *port;
    }
    let server = tiny_http::Server::http("127.0.0.1:0").expect("failed to bind stream server");
    let port = server
        .server_addr()
        .to_ip()
        .expect("stream server is not ip")
        .port();
    let _ = STREAM_PORT.set(port);
    std::thread::spawn(move || {
        for request in server.incoming_requests() {
            // 每次 Range 请求独立线程处理，避免长视频流阻塞后续 seek / 并发 Range 请求。
            std::thread::spawn(move || handle_stream_http(request));
        }
    });
    port
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LazyStreamSpec {
    size: u64,
    content_type: String,
    sizes: Vec<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LazyStreamRequest {
    request_id: u64,
    index: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LazyStreamRegistration {
    url: String,
    stream_id: String,
}

type SegmentResult = Result<Arc<Vec<u8>>, String>;

struct PendingSegment {
    waiters: Vec<std::sync::mpsc::Sender<SegmentResult>>,
}

struct PendingState {
    by_index: HashMap<usize, PendingSegment>,
    by_request: HashMap<u64, usize>,
}

struct LazyStreamCache {
    order: VecDeque<usize>,
    entries: HashMap<usize, Arc<Vec<u8>>>,
    bytes: usize,
}

struct LazyStream {
    spec: LazyStreamSpec,
    offsets: Vec<u64>,
    cache: Mutex<LazyStreamCache>,
    pending: Mutex<PendingState>,
    queue_tx: std::sync::mpsc::Sender<LazyStreamRequest>,
    queue_rx: Mutex<std::sync::mpsc::Receiver<LazyStreamRequest>>,
    next_request_id: AtomicU64,
    closed: AtomicBool,
}

const LAZY_CACHE_SEGMENTS: usize = 3;
const LAZY_CACHE_BYTES: usize = 64 * 1024 * 1024;

static LAZY_STREAMS: OnceLock<Mutex<HashMap<String, Arc<LazyStream>>>> = OnceLock::new();

fn lazy_streams() -> &'static Mutex<HashMap<String, Arc<LazyStream>>> {
    LAZY_STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lazy_cache_get(stream: &LazyStream, index: usize) -> Option<Arc<Vec<u8>>> {
    let mut cache = stream.cache.lock().ok()?;
    let value = cache.entries.get(&index).cloned()?;
    if let Some(position) = cache.order.iter().position(|entry| *entry == index) {
        cache.order.remove(position);
    }
    cache.order.push_back(index);
    Some(value)
}

fn lazy_cache_put(stream: &LazyStream, index: usize, value: Arc<Vec<u8>>) {
    let Ok(mut cache) = stream.cache.lock() else { return };
    if value.len() > LAZY_CACHE_BYTES {
        return;
    }
    if let Some(previous) = cache.entries.remove(&index) {
        cache.bytes = cache.bytes.saturating_sub(previous.len());
        if let Some(position) = cache.order.iter().position(|entry| *entry == index) {
            cache.order.remove(position);
        }
    }
    cache.bytes += value.len();
    cache.entries.insert(index, value);
    cache.order.push_back(index);
    while cache.entries.len() > LAZY_CACHE_SEGMENTS || cache.bytes > LAZY_CACHE_BYTES {
        let Some(first) = cache.order.pop_front() else { break };
        if let Some(previous) = cache.entries.remove(&first) {
            cache.bytes = cache.bytes.saturating_sub(previous.len());
        }
    }
}

fn lazy_segment(stream: &Arc<LazyStream>, index: usize) -> SegmentResult {
    if let Some(value) = lazy_cache_get(stream, index) {
        return Ok(value);
    }
    let (tx, rx) = std::sync::mpsc::channel::<SegmentResult>();
    {
        let mut pending = stream.pending.lock().map_err(|error| error.to_string())?;
        if let Some(entry) = pending.by_index.get_mut(&index) {
            entry.waiters.push(tx);
        } else {
            let request_id = stream.next_request_id.fetch_add(1, Ordering::SeqCst);
            pending
                .by_index
                .insert(index, PendingSegment { waiters: vec![tx] });
            pending.by_request.insert(request_id, index);
            let request = LazyStreamRequest { request_id, index };
            if stream.queue_tx.send(request).is_err() {
                pending.by_index.remove(&index);
                pending.by_request.remove(&request_id);
                return Err("原生流已关闭".to_string());
            }
        }
    }
    match rx.recv_timeout(std::time::Duration::from_secs(180)) {
        Ok(result) => result,
        Err(_) => Err(format!("等待页面解密分片 {index} 超时")),
    }
}

fn lazy_segment_index_at(stream: &LazyStream, offset: u64) -> usize {
    let length = stream.offsets.len();
    if length == 0 {
        return 0;
    }
    let mut low = 0usize;
    let mut high = length;
    while low < high {
        let mid = (low + high) / 2;
        let start = stream.offsets[mid];
        let end = start + stream.spec.sizes.get(mid).copied().unwrap_or(0);
        if offset < start {
            high = mid;
        } else if offset >= end {
            low = mid + 1;
        } else {
            return mid;
        }
    }
    low.min(length - 1)
}

fn spawn_lazy_range_stream(
    stream: Arc<LazyStream>,
    start: u64,
    end: u64,
) -> std::sync::mpsc::Receiver<Result<Vec<u8>, String>> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(4);
    std::thread::spawn(move || {
        let total = stream.spec.sizes.len();
        let mut index = lazy_segment_index_at(&stream, start);
        while index < total {
            let segment_start = stream.offsets[index];
            let segment_size = stream.spec.sizes[index];
            if segment_size == 0 {
                index += 1;
                continue;
            }
            let segment_end = segment_start + segment_size;
            if segment_start > end {
                break;
            }
            let plain = match lazy_segment(&stream, index) {
                Ok(value) => value,
                Err(error) => {
                    let _ = tx.send(Err(error));
                    return;
                }
            };
            let from = start.saturating_sub(segment_start) as usize;
            let to = ((end + 1).min(segment_end) - segment_start) as usize;
            if from < to && to <= plain.len() {
                for chunk in plain[from..to].chunks(64 * 1024) {
                    if tx.send(Ok(chunk.to_vec())).is_err() {
                        return;
                    }
                }
            }
            index += 1;
        }
    });
    rx
}

fn handle_lazy_stream_http(request: tiny_http::Request) {
    let url = request.url().to_string();
    let id = url
        .trim_start_matches("/lazystream/")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string();
    let stream = lazy_streams()
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());
    let Some(stream) = stream else {
        let _ = request.respond(tiny_http::Response::from_string("stream not found").with_status_code(404));
        return;
    };

    let range_header = request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Range"))
        .map(|header| header.value.as_str().to_string());
    let Some((start, end, partial)) = parse_byte_range(range_header.as_deref(), stream.spec.size) else {
        let _ = request.respond(
            tiny_http::Response::from_string("range not satisfiable")
                .with_status_code(416)
                .with_header(
                    stream_http_header("Content-Range", &format!("bytes */{}", stream.spec.size)).unwrap(),
                ),
        );
        return;
    };
    let content_range = format!("bytes {}-{}/{}", start, end, stream.spec.size);
    let body_length = (end - start + 1) as usize;
    let status = if partial { 206 } else { 200 };
    let headers = stream_headers(
        &stream.spec.content_type,
        if partial { Some(&content_range) } else { None },
    );
    if request.method() == &tiny_http::Method::Head {
        let response = tiny_http::Response::new(
            tiny_http::StatusCode(status),
            headers,
            std::io::empty(),
            Some(body_length),
            None,
        );
        let _ = request.respond(response);
        return;
    }

    let rx = spawn_lazy_range_stream(stream.clone(), start, end);
    let reader = ChannelReader {
        rx,
        buffer: Vec::new(),
        offset: 0,
    };
    let response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        headers,
        reader,
        Some(body_length),
        None,
    );
    let _ = request.respond(response);
}

#[tauri::command]
fn register_lazy_stream(spec: LazyStreamSpec) -> Result<LazyStreamRegistration, String> {
    if spec.sizes.is_empty() {
        return Err("无效的按需解密流：缺少分片表".to_string());
    }
    let mut offsets = Vec::with_capacity(spec.sizes.len());
    let mut total = 0u64;
    for size in &spec.sizes {
        offsets.push(total);
        total = total
            .checked_add(*size)
            .ok_or_else(|| "分片大小溢出".to_string())?;
    }
    if total == 0 {
        return Err("无效的按需解密流：总大小为 0".to_string());
    }
    let mut spec = spec;
    spec.size = total;
    let (queue_tx, queue_rx) = std::sync::mpsc::channel::<LazyStreamRequest>();
    let stream = Arc::new(LazyStream {
        spec,
        offsets,
        cache: Mutex::new(LazyStreamCache {
            order: VecDeque::new(),
            entries: HashMap::new(),
            bytes: 0,
        }),
        pending: Mutex::new(PendingState {
            by_index: HashMap::new(),
            by_request: HashMap::new(),
        }),
        queue_tx,
        queue_rx: Mutex::new(queue_rx),
        next_request_id: AtomicU64::new(1),
        closed: AtomicBool::new(false),
    });
    let port = ensure_stream_server();
    let id = format!(
        "{:x}{:x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos(),
        std::process::id()
    );
    lazy_streams()
        .lock()
        .map_err(|error| error.to_string())?
        .insert(id.clone(), stream);
    Ok(LazyStreamRegistration {
        url: format!("http://127.0.0.1:{port}/lazystream/{id}"),
        stream_id: id,
    })
}

#[tauri::command]
async fn stream_wait_request(
    stream_id: String,
    timeout_ms: Option<u64>,
) -> Result<Option<LazyStreamRequest>, String> {
    let stream = lazy_streams()
        .lock()
        .map_err(|error| error.to_string())?
        .get(&stream_id)
        .cloned()
        .ok_or_else(|| "按需解密流不存在或已结束".to_string())?;
    let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(100, 60000));
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<LazyStreamRequest>, String> {
        if stream.closed.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let rx = stream.queue_rx.lock().map_err(|error| error.to_string())?;
        match rx.recv_timeout(timeout) {
            Ok(request) => Ok(Some(request)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Ok(None),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn stream_supply_segment(
    stream_id: String,
    request_id: u64,
    data_base64: String,
) -> Result<(), String> {
    let stream = lazy_streams()
        .lock()
        .map_err(|error| error.to_string())?
        .get(&stream_id)
        .cloned()
        .ok_or_else(|| "按需解密流不存在或已结束".to_string())?;
    let index = {
        let mut pending = stream.pending.lock().map_err(|error| error.to_string())?;
        pending
            .by_request
            .remove(&request_id)
            .ok_or_else(|| "分片请求已失效".to_string())?
    };
    let decoded = BASE64.decode(data_base64).map_err(|error| error.to_string());
    let result: SegmentResult = match decoded {
        Ok(bytes) => {
            let expected = stream.spec.sizes.get(index).copied().unwrap_or(0) as usize;
            if expected > 0 && bytes.len() != expected {
                Err(format!(
                    "分片 {index} 大小不一致：预期 {expected}，实际 {}",
                    bytes.len()
                ))
            } else {
                Ok(Arc::new(bytes))
            }
        }
        Err(error) => Err(format!("分片 {index} 数据解码失败：{error}")),
    };
    let waiters = {
        let mut pending = stream.pending.lock().map_err(|error| error.to_string())?;
        pending
            .by_index
            .remove(&index)
            .map(|entry| entry.waiters)
            .unwrap_or_default()
    };
    if let Ok(data) = &result {
        lazy_cache_put(&stream, index, data.clone());
    }
    for waiter in waiters {
        let _ = waiter.send(result.clone());
    }
    Ok(())
}

#[tauri::command]
fn stream_fail_segment(stream_id: String, request_id: u64, error: String) -> Result<(), String> {
    let stream = lazy_streams()
        .lock()
        .map_err(|error| error.to_string())?
        .get(&stream_id)
        .cloned()
        .ok_or_else(|| "按需解密流不存在或已结束".to_string())?;
    let index = {
        let mut pending = stream.pending.lock().map_err(|error| error.to_string())?;
        pending.by_request.remove(&request_id)
    };
    let waiters = match index {
        Some(index) => {
            let mut pending = stream.pending.lock().map_err(|error| error.to_string())?;
            pending
                .by_index
                .remove(&index)
                .map(|entry| entry.waiters)
                .unwrap_or_default()
        }
        None => Vec::new(),
    };
    let message = if error.trim().is_empty() {
        "分片读取失败".to_string()
    } else {
        error
    };
    for waiter in waiters {
        let _ = waiter.send(Err(message.clone()));
    }
    Ok(())
}

#[tauri::command]
fn unregister_lazy_stream(stream_id: String) -> Result<(), String> {
    if let Some(stream) = lazy_streams()
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&stream_id)
    {
        stream.closed.store(true, Ordering::SeqCst);
        // 唤醒正在长轮询的页面，让清理立即结束。
        let _ = stream.queue_tx.send(LazyStreamRequest {
            request_id: 0,
            index: usize::MAX,
        });
        if let Ok(mut pending) = stream.pending.lock() {
            let entries: Vec<PendingSegment> = pending
                .by_index
                .drain()
                .map(|(_, entry)| entry)
                .collect();
            pending.by_request.clear();
            for entry in entries {
                for waiter in entry.waiters {
                    let _ = waiter.send(Err("播放流已关闭".to_string()));
                }
            }
        }
        if let Ok(mut cache) = stream.cache.lock() {
            cache.entries.clear();
            cache.order.clear();
            cache.bytes = 0;
        }
    }
    Ok(())
}

#[tauri::command]
fn register_stream(spec: StreamSpec) -> Result<String, String> {
    let port = ensure_stream_server();
    let id = format!(
        "{:x}{:x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos(),
        std::process::id()
    );
    stream_map()
        .lock()
        .map_err(|error| error.to_string())?
        .insert(id.clone(), Arc::new(spec));
    Ok(format!("http://127.0.0.1:{port}/stream/{id}"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HttpRequestInput {
    method: String,
    url: String,
    headers: Option<HashMap<String, String>>,
    body_base64: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpResponseOutput {
    status: u16,
    headers: HashMap<String, String>,
    body_base64: String,
}

#[tauri::command]
async fn http_request(input: HttpRequestInput) -> Result<HttpResponseOutput, String> {
    let client = shared_http_client()?;
    let method = reqwest::Method::from_bytes(input.method.as_bytes())
        .map_err(|error| error.to_string())?;
    let mut request = client.request(method, &input.url);
    if let Some(headers) = input.headers {
        for (name, value) in headers {
            request = request.header(name, value);
        }
    }
    if let Some(body) = input.body_base64 {
        let bytes = BASE64.decode(body).map_err(|error| error.to_string())?;
        request = request.body(bytes);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                value.to_str().unwrap_or_default().to_string(),
            )
        })
        .collect::<HashMap<String, String>>();
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    Ok(HttpResponseOutput {
        status,
        headers,
        body_base64: BASE64.encode(bytes),
    })
}

#[tauri::command]
async fn ffmpeg_execute(
    state: State<'_, DesktopState>,
    command: String,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let _ = &state;
        return android_ffmpeg_call(Some(&command));
    }
    #[cfg(not(target_os = "android"))]
    {
        let path = configured_ffmpeg(&state)
            .or_else(|| {
                std::env::var("ZHENKU_FFMPEG")
                    .ok()
                    .filter(|value| !value.trim().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| PathBuf::from("ffmpeg"));
        let args = shlex::split(&command).ok_or_else(|| "无法解析 FFmpeg 参数".to_string())?;
        let mut process = Command::new(&path);
        process.args(args);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            process.creation_flags(0x0800_0000);
        }
        let output = process.output().map_err(|error| error.to_string())?;
        let mut text = String::from_utf8_lossy(&output.stdout).to_string();
        text.push_str(&String::from_utf8_lossy(&output.stderr));
        if output.status.success() {
            Ok(text)
        } else {
            Err(text)
        }
    }
}

#[tauri::command]
async fn save_file(app: tauri::AppHandle, file_name: String, bytes: Vec<u8>) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        let _ = &app;
        let picked = tauri::async_runtime::spawn_blocking(move || {
            rfd::FileDialog::new()
                .set_file_name(&file_name)
                .set_title("保存帧库导出文件")
                .save_file()
        })
        .await
        .map_err(|error| error.to_string())?;

        let Some(path) = picked else {
            return Ok(None);
        };
        let target = path.clone();
        tauri::async_runtime::spawn_blocking(move || std::fs::write(&target, bytes))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())?;
        return Ok(Some(path.to_string_lossy().to_string()));
    }
    #[cfg(not(desktop))]
    {
        use tauri::Manager;
        let safe_name = file_name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("zhenku-export")
            .to_string();
        let dir = app
            .path()
            .download_dir()
            .or_else(|_| app.path().document_dir())
            .map_err(|error| error.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let target = dir.join(safe_name);
        std::fs::write(&target, bytes).map_err(|error| error.to_string())?;
        Ok(Some(target.to_string_lossy().to_string()))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(DesktopState::default())
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            pick_ffmpeg,
            save_file,
            http_request,
            md5_hex_base64,
            ffmpeg_execute,
            register_stream,
            register_lazy_stream,
            stream_wait_request,
            stream_supply_segment,
            stream_fail_segment,
            unregister_lazy_stream
        ])
        .run(tauri::generate_context!())
        .expect("error while running zhenku desktop");
}

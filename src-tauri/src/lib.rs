use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io::Cursor,
    path::{Path, PathBuf},
    sync::Arc,
    time::UNIX_EPOCH,
};

use image::{
    codecs::{jpeg, png},
    ImageEncoder,
};
use percent_encoding::percent_decode_str;
use serde::Serialize;
use tauri::{
    http::{header, Response, StatusCode},
    Manager, UriSchemeContext, UriSchemeResponder,
};
use tokio::sync::Semaphore;
use walkdir::WalkDir;

/// Longest edge of generated thumbnails, in pixels.
const THUMB_MAX: u32 = 320;
/// Images whose dimensions already fit are served as-is.
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg",
];
/// Formats the `image` crate can decode for thumbnails; others are served raw.
const THUMBABLE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];

#[derive(Serialize)]
struct ImageEntry {
    name: String,
    path: String,
    size: u64,
}

#[derive(Serialize)]
struct FolderEntry {
    /// Path relative to the scanned root, using `/` separators ("" for the root itself).
    rel: String,
    path: String,
    images: Vec<ImageEntry>,
}

fn ext_of(p: &Path) -> Option<String> {
    p.extension().map(|e| e.to_string_lossy().to_ascii_lowercase())
}

fn is_image(p: &Path) -> bool {
    ext_of(p).is_some_and(|e| IMAGE_EXTS.contains(&e.as_str()))
}

/// Recursively scans `root` and returns every folder that directly contains images.
#[tauri::command]
async fn scan_folder(root: String) -> Result<Vec<FolderEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&PathBuf::from(root)))
        .await
        .map_err(|e| e.to_string())?
}

fn scan(root: &Path) -> Result<Vec<FolderEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Not a folder: {}", root.display()));
    }
    let mut folders: Vec<FolderEntry> = Vec::new();
    let mut current: Option<FolderEntry> = None;

    // contents_first(false) + sort_by_file_name keeps each folder's files contiguous
    // only if files come before subdirs, so group by parent explicitly instead.
    let mut by_dir: std::collections::BTreeMap<PathBuf, Vec<ImageEntry>> = Default::default();
    for entry in WalkDir::new(root)
        .follow_links(true)
        .into_iter()
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() || !is_image(entry.path()) {
            continue;
        }
        let parent = entry.path().parent().unwrap_or(root).to_path_buf();
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        by_dir.entry(parent).or_default().push(ImageEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path().to_string_lossy().into_owned(),
            size,
        });
    }
    for (dir, images) in by_dir {
        let rel = dir
            .strip_prefix(root)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        folders.push(FolderEntry {
            rel,
            path: dir.to_string_lossy().into_owned(),
            images,
        });
    }
    if let Some(f) = current.take() {
        folders.push(f);
    }
    Ok(folders)
}

/// Folder passed on the command line (e.g. "Open with" / drag onto the exe).
#[tauri::command]
fn initial_path() -> Option<String> {
    std::env::args().nth(1).filter(|p| Path::new(p).is_dir())
}

fn mime_for(p: &Path) -> &'static str {
    match ext_of(p).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        Some("svg") => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

fn path_from_uri(uri: &tauri::http::Uri) -> PathBuf {
    let raw = uri.path().trim_start_matches('/');
    PathBuf::from(percent_decode_str(raw).decode_utf8_lossy().into_owned())
}

fn respond(responder: UriSchemeResponder, status: StatusCode, mime: &str, body: Vec<u8>) {
    let res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "max-age=31536000, immutable")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap();
    responder.respond(res);
}

/// MIME type from the file's magic bytes, falling back to its extension.
fn sniff_mime(bytes: &[u8], path: &Path) -> &'static str {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xFF, 0xD8, 0xFF, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [b'B', b'M', ..] => "image/bmp",
        _ => mime_for(path),
    }
}

fn serve_file(path: &Path) -> (StatusCode, &'static str, Vec<u8>) {
    match fs::read(path) {
        Ok(bytes) => (StatusCode::OK, sniff_mime(&bytes, path), bytes),
        Err(_) => (StatusCode::NOT_FOUND, "text/plain", b"not found".to_vec()),
    }
}

struct ThumbState {
    cache_dir: PathBuf,
    /// Limits concurrent decodes so a fast scroll does not spawn hundreds of them.
    permits: Semaphore,
}

fn cache_key(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    meta.len().hash(&mut h);
    mtime.hash(&mut h);
    THUMB_MAX.hash(&mut h);
    Some(format!("{:016x}", h.finish()))
}

/// Opens an image by its content, not its extension: game rips often store
/// WebP or JPEG data in files named `.png`.
fn reader(path: &Path) -> Option<image::ImageReader<std::io::BufReader<fs::File>>> {
    image::ImageReader::open(path).ok()?.with_guessed_format().ok()
}

fn make_thumb(path: &Path) -> Result<Vec<u8>, String> {
    let img = reader(path)
        .ok_or("cannot open")?
        .decode()
        .map_err(|e| e.to_string())?;
    let thumb = img.thumbnail(THUMB_MAX, THUMB_MAX).into_rgba8();
    let (w, h) = thumb.dimensions();
    let mut out = Cursor::new(Vec::new());
    if thumb.pixels().all(|p| p[3] == 255) {
        // Opaque: JPEG is far smaller than PNG for photos / CG.
        let rgb = image::DynamicImage::ImageRgba8(thumb).into_rgb8();
        jpeg::JpegEncoder::new_with_quality(&mut out, 85)
            .write_image(rgb.as_raw(), w, h, image::ExtendedColorType::Rgb8)
    } else {
        png::PngEncoder::new_with_quality(&mut out, png::CompressionType::Fast, png::FilterType::Adaptive)
            .write_image(thumb.as_raw(), w, h, image::ExtendedColorType::Rgba8)
    }
    .map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

enum ThumbPlan {
    Ready((StatusCode, &'static str, Vec<u8>)),
    Generate(Option<PathBuf>),
}

/// Cheap checks done before taking a decode permit: raw small images and cache hits.
fn plan_thumb(cache_dir: &Path, path: &Path) -> ThumbPlan {
    let thumbable = ext_of(path).is_some_and(|e| THUMBABLE_EXTS.contains(&e.as_str()));
    if !thumbable {
        return ThumbPlan::Ready(serve_file(path));
    }
    // Small images are served directly: cheaper than resizing.
    if let Some(Ok((w, h))) = reader(path).map(|r| r.into_dimensions()) {
        if w <= THUMB_MAX && h <= THUMB_MAX {
            return ThumbPlan::Ready(serve_file(path));
        }
    }
    let cached = cache_key(path).map(|k| cache_dir.join(k));
    if let Some(c) = &cached {
        if let Ok(bytes) = fs::read(c) {
            return ThumbPlan::Ready((StatusCode::OK, sniff_mime(&bytes, c), bytes));
        }
    }
    ThumbPlan::Generate(cached)
}

async fn thumb_response(state: Arc<ThumbState>, path: PathBuf) -> (StatusCode, &'static str, Vec<u8>) {
    let (dir, p) = (state.cache_dir.clone(), path.clone());
    let cached = match tauri::async_runtime::spawn_blocking(move || plan_thumb(&dir, &p))
        .await
        .unwrap()
    {
        ThumbPlan::Ready(r) => return r,
        ThumbPlan::Generate(c) => c,
    };
    let _permit = state.permits.acquire().await.unwrap();
    tauri::async_runtime::spawn_blocking(move || match make_thumb(&path) {
        Ok(bytes) => {
            if let Some(c) = cached {
                let _ = fs::write(c, &bytes);
            }
            (StatusCode::OK, sniff_mime(&bytes, &path), bytes)
        }
        // Fall back to the original if it cannot be decoded.
        Err(_) => serve_file(&path),
    })
    .await
    .unwrap()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let mut win = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("MoeGallery")
                .inner_size(1400.0, 900.0)
                .min_inner_size(640.0, 400.0);
            // Opt-in DevTools protocol port for automated UI checks.
            if let Ok(port) = std::env::var("MOEGALLERY_CDP_PORT") {
                win = win.additional_browser_args(&format!(
                    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}"
                ));
            }
            win.build()?;

            let cache_dir = app.path().app_cache_dir()?.join("thumbs");
            fs::create_dir_all(&cache_dir)?;
            let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
            app.manage(Arc::new(ThumbState {
                cache_dir,
                permits: Semaphore::new(workers),
            }));
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(
            "thumb",
            |ctx: UriSchemeContext<'_, tauri::Wry>, request, responder| {
                let state = ctx.app_handle().state::<Arc<ThumbState>>().inner().clone();
                let path = path_from_uri(request.uri());
                tauri::async_runtime::spawn(async move {
                    let (status, mime, body) = thumb_response(state, path).await;
                    respond(responder, status, mime, body);
                });
            },
        )
        .register_asynchronous_uri_scheme_protocol("full", |_ctx, request, responder| {
            let path = path_from_uri(request.uri());
            tauri::async_runtime::spawn_blocking(move || {
                let (status, mime, body) = serve_file(&path);
                respond(responder, status, mime, body);
            });
        })
        .invoke_handler(tauri::generate_handler![scan_folder, initial_path])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

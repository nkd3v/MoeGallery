# MoeGallery

A fast Tauri photo viewer that shows **every image in a folder and all of its subfolders on one scrolling page**, grouped by folder — no more clicking into each folder to see what's inside.

## Features

- Recursive scan (png, jpg, gif, webp, bmp, avif, ico, svg), folders and files in natural order
- Folder tree sidebar with image counts; click to jump, current folder is highlighted while scrolling
- Thumbnails generated in Rust, cached on disk (`%LOCALAPPDATA%\com.user.moegallery\thumbs`); small images are shown directly
- Lazy loading, so folders with thousands of images open instantly
- Filter by file or folder name (Ctrl+F)
- Thumbnail size slider (or Ctrl + mouse wheel)
- Full-size viewer: ←/→ (or mouse wheel) moves across *all* images, F / click toggles fit vs 100%, "Show in folder", Esc closes
- Open via button (Ctrl+O), pasting a path, dropping a folder on the window, or passing a folder as the first argument
- Remembers the last folder and thumbnail size

## Develop

```powershell
npm install
npm run tauri dev
```

## Build

```powershell
npm run tauri build
```

The exe is at `src-tauri/target/release/moegallery.exe`, the installer under `src-tauri/target/release/bundle/nsis/`.

## License

Proprietary — all rights reserved. See [LICENSE](LICENSE).

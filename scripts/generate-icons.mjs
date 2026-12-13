import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { imagesToIco } from "png-to-ico";
import { readPNG, resize } from "png-to-ico/lib/png.js";

// Keep the supplied artwork untouched. All shipped images derive from this file.
const source = await readPNG(fileURLToPath(new URL("../docs/icon.png", import.meta.url)));
if (source.width !== source.height) throw new Error("docs/icon.png must be square");
removeCornerMatte(source);

const build = new URL("../build/", import.meta.url);
const assets = new URL("../src/renderer/src/assets/", import.meta.url);
await mkdir(build, { recursive: true });
await mkdir(assets, { recursive: true });

const MACOS_CANVAS = 1024;
const MACOS_BODY = 824;
const MACOS_PAD = (MACOS_CANVAS - MACOS_BODY) / 2; // 100
// readPNG 返回的是普通对象，只有 resize() 产出真正的 PNG 实例（带 pack()）。
// 从这里取类，避免新增 pngjs 依赖、也不动 package-lock。
const PNG = resize(source, 1, 1).constructor;

const sizes = [16, 24, 32, 48, 64, 128, 256];
await writeFile(new URL("icon.ico", build), imagesToIco(sizes.map(size => resize(source, size, size))));
await writePng(new URL("icon.png", build), resize(source, 1024, 1024));
// macOS 专用母版：Apple 几何契约要求 1024 画布内本体 824×824、四边留白 100。
// electron-builder 只会等比缩放转 .icns，不做留白，所以留白必须画进 PNG。
// Windows 继续用上面的满幅 icon.png / icon.ico —— 满幅才是 Windows 的正确做法。
await writePng(new URL("icon-macos.png", build), macosMaster(source));
await writePng(new URL("rally-mark.png", assets), resize(source, 320, 320));
await writePng(new URL("rally-favicon.png", assets), resize(source, 64, 64));
console.log("Generated transparent Rally icons from docs/icon.png: Windows ICO (7 pages), 1024px app icon, macOS 824/1024 master, 320px mark, 64px favicon");

/** 1024 透明画布 + 824 本体居中，本体按 alpha>=250 包围盒裁出后双轴分别缩放。 */
function macosMaster(image) {
  const box = alphaBox(image, 250);
  const cropped = new PNG({ width: box.width, height: box.height });
  for (let y = 0; y < box.height; y++) {
    const from = ((box.top + y) * image.width + box.left) * 4;
    cropped.data.set(image.data.subarray(from, from + box.width * 4), y * box.width * 4);
  }
  const body = resize(cropped, MACOS_BODY, MACOS_BODY);
  const canvas = new PNG({ width: MACOS_CANVAS, height: MACOS_CANVAS });
  canvas.data.fill(0);
  for (let y = 0; y < MACOS_BODY; y++) {
    const from = y * MACOS_BODY * 4;
    canvas.data.set(body.data.subarray(from, from + MACOS_BODY * 4), ((MACOS_PAD + y) * MACOS_CANVAS + MACOS_PAD) * 4);
  }
  return canvas;
}

/** alpha >= threshold 的包围盒；全透明时退化为整幅画布。 */
function alphaBox(image, threshold) {
  const { width, height, data } = image;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] < threshold) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < left || bottom < top) return { left: 0, top: 0, width, height };
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

function writePng(path, image) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    image.on("data", chunk => chunks.push(chunk));
    image.on("error", reject);
    image.on("end", () => writeFile(path, Buffer.concat(chunks)).then(resolve, reject));
    image.pack();
  });
}

/** Remove only the black matte connected to the four corners, never dark artwork. */
function removeCornerMatte(image) {
  const { width, height, data } = image;
  const corners = [0, width - 1, width * (height - 1), width * height - 1];
  const brightness = index => Math.max(data[index * 4], data[index * 4 + 1], data[index * 4 + 2]);
  // Already-transparent artwork needs no matting. Do not alter a future full-bleed icon.
  if (!corners.every(index => data[index * 4 + 3] === 255 && brightness(index) < 24)) return;
  const outside = new Uint8Array(width * height);
  const pending = [...corners];
  while (pending.length) {
    const index = pending.pop();
    if (outside[index] || brightness(index) >= 240) continue;
    outside[index] = 1;
    const x = index % width;
    const y = Math.floor(index / width);
    if (x > 0) pending.push(index - 1);
    if (x + 1 < width) pending.push(index + 1);
    if (y > 0) pending.push(index - width);
    if (y + 1 < height) pending.push(index + width);
  }
  for (let index = 0; index < outside.length; index++) {
    if (!outside[index]) continue;
    const offset = index * 4;
    const value = brightness(index);
    data[offset + 3] = 0;
    if (value < 24) continue;
    // Recover the light rounded edge from its black matte to avoid a dark fringe.
    const x = index % width;
    const y = Math.floor(index / width);
    let inner = -1;
    let nearest = Infinity;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
        const neighbor = (y + dy) * width + x + dx;
        const distance = dx * dx + dy * dy;
        if (!outside[neighbor] && distance < nearest) { inner = neighbor; nearest = distance; }
      }
    }
    if (inner < 0) continue;
    data[offset + 3] = Math.round(255 * (value - 24) / (brightness(inner) - 24));
    for (let channel = 0; channel < 3; channel++) data[offset + channel] = data[inner * 4 + channel];
  }
}

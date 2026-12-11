"use strict";

/**
 * Lưu ảnh chân dung học viên (tiếp sinh) ra ổ đĩa thay vì base64 trong DB.
 * Cấu trúc: <TS_IMG_DIR>/<moto|oto>/<YYYY>/<MM>/<ma_ho_so>.<ext> (chụp lại thì ghi đè)
 * Mặc định TS_IMG_DIR = D:\ts-img. Trong DB chỉ lưu "file:moto/2026/12/xxx.jpg".
 */

const fs = require("fs");
const path = require("path");

const ROOT = process.env.TS_IMG_DIR || "D:\\ts-img";
const PREFIX = "file:";
const EXT = { jpeg: "jpg", png: "png", webp: "webp" };
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

const pad = (n) => String(n).padStart(2, "0");

function nhomHang(hs = {}) {
  const hang = String(hs.hang || "").trim().toUpperCase();
  if (hang) return hang.startsWith("A") ? "moto" : "oto";
  return /mô tô|mo to/i.test(hs.khoa_hoc || "") || !hs.khoa_hoc ? "moto" : "oto";
}

/** Ghi ảnh data URL ra file, trả về giá trị lưu DB ("file:...") */
async function luuAnh(hs, dataUrl, ngay = new Date()) {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/s.exec(dataUrl || "");
  if (!m) throw new Error("Ảnh không hợp lệ");
  const d = ngay instanceof Date && !isNaN(ngay) ? ngay : new Date();
  const rel = path.posix.join(nhomHang(hs), String(d.getFullYear()), pad(d.getMonth() + 1));
  const ten = `${String(hs.ma_ho_so || hs.id).replace(/[^\w.-]/g, "_")}.${EXT[m[1]]}`;
  const dir = path.join(ROOT, rel);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, ten), Buffer.from(m[2], "base64"));
  return `${PREFIX}${rel}/${ten}`;
}

/** Giá trị DB -> data URL cho FE (ảnh cũ base64 trả nguyên) */
async function docAnh(val) {
  if (!val || !val.startsWith(PREFIX)) return val || null;
  const rel = val.slice(PREFIX.length);
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(path.resolve(ROOT))) return null;
  try {
    const buf = await fs.promises.readFile(file);
    const ext = path.extname(file).slice(1).toLowerCase();
    return `data:${MIME[ext] || "image/jpeg"};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

/** Xoá file ảnh cũ (giá trị DB "file:..."), bỏ qua nếu không có / lỗi */
async function xoaAnh(val) {
  if (!val || !val.startsWith(PREFIX)) return;
  const file = path.resolve(ROOT, val.slice(PREFIX.length));
  if (!file.startsWith(path.resolve(ROOT) + path.sep)) return;
  await fs.promises.unlink(file).catch(() => {});
}


/**
 * Ảnh minh chứng (chụp màn hình...) của 1 nghiệp vụ: <TS_IMG_DIR>/minh-chung/<YYYY>/<MM>/<ma_ho_so>-<hau_to>.<ext>
 * Trả về giá trị lưu DB ("file:...").
 */
async function luuMinhChung(hs, dataUrl, hauTo, ngay = new Date()) {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/s.exec(dataUrl || "");
  if (!m) throw new Error("Ảnh minh chứng không hợp lệ (chỉ nhận JPG, PNG, WEBP)");
  const d = ngay instanceof Date && !isNaN(ngay) ? ngay : new Date();
  const rel = path.posix.join("minh-chung", String(d.getFullYear()), pad(d.getMonth() + 1));
  const ten = `${String(hs.ma_ho_so || hs.id).replace(/[^\w.-]/g, "_")}-${String(hauTo).replace(/[^\w.-]/g, "_")}.${EXT[m[1]]}`;
  const dir = path.join(ROOT, rel);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, ten), Buffer.from(m[2], "base64"));
  return `${PREFIX}${rel}/${ten}`;
}

module.exports = { luuAnh, luuMinhChung, docAnh, xoaAnh, ROOT };

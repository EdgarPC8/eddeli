/**
 * Optimiza video/audio para streaming progresivo (reproduce mientras descarga).
 * Si hay ffmpeg: remux con -movflags +faststart (moov al inicio del MP4/M4A).
 * Sin ffmpeg: no modifica el archivo (el cliente igual puede streamear si el
 * contenedor ya es progressive y el static sirve Range).
 */
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { spawn } from "child_process";

/** Contenedores donde -movflags +faststart aplica (moov al inicio). */
const FASTSTART_EXT = new Set([".mp4", ".m4v", ".mov", ".m4a"]);

let ffmpegPathCache = undefined;

export async function resolveFfmpegPath() {
  if (ffmpegPathCache !== undefined) return ffmpegPathCache;
  const candidates = ["ffmpeg", "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
  for (const bin of candidates) {
    const ok = await new Promise((resolve) => {
      const child = spawn(bin, ["-version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    });
    if (ok) {
      ffmpegPathCache = bin;
      return bin;
    }
  }
  ffmpegPathCache = null;
  return null;
}

function runFfmpeg(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => {
      err += String(chunk);
      if (err.length > 4000) err = err.slice(-4000);
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ffmpeg exit ${code}`));
    });
  });
}

/**
 * Remux in-place para progressive download (mismo contenedor, sin re-encode).
 * @returns {{ optimized: boolean, reason?: string }}
 */
export async function optimizeMediaForStreaming(absolutePath) {
  const full = path.resolve(String(absolutePath || ""));
  if (!full || !fs.existsSync(full)) {
    return { optimized: false, reason: "missing_file" };
  }
  const ext = path.extname(full).toLowerCase();
  // MP3/AAC ya son streamables por naturaleza; no remuxear con movflags
  if (!FASTSTART_EXT.has(ext)) {
    return { optimized: false, reason: "unsupported_ext" };
  }

  const ffmpeg = await resolveFfmpegPath();
  if (!ffmpeg) {
    return { optimized: false, reason: "no_ffmpeg" };
  }

  const tmp = `${full}.streamtmp${ext}`;
  try {
    if (fs.existsSync(tmp)) await fsp.unlink(tmp);
    // remux: copia codecs, mueve moov al inicio (clave para no bajar todo el archivo)
    await runFfmpeg(ffmpeg, [
      "-y",
      "-i",
      full,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      tmp,
    ]);
    const st = await fsp.stat(tmp);
    if (!st.size) {
      await fsp.unlink(tmp).catch(() => {});
      return { optimized: false, reason: "empty_output" };
    }
    await fsp.rename(tmp, full);
    return { optimized: true };
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    return {
      optimized: false,
      reason: "ffmpeg_failed",
      message: err?.message || String(err),
    };
  }
}

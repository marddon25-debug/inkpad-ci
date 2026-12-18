"use client";
import { withBase } from "@/lib/basePath";

/** Shrink a picture to at most 512 px on its long side and encode it as WebP (JPEG where the
 *  browser cannot encode WebP), stepping quality down until it fits the 96 KB upload limit. */
async function shrink(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error("Choose a PNG, JPEG, WebP or GIF image.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.9, 0.8, 0.7, 0.55, 0.4]) {
    for (const type of ["image/webp", "image/jpeg"]) {
      const dataUri = canvas.toDataURL(type, quality);
      if (!dataUri.startsWith(`data:${type}`)) continue; // this browser cannot encode that type
      if ((dataUri.length - dataUri.indexOf(",") - 1) * 0.75 <= 96 * 1024) return dataUri;
    }
  }
  throw new Error("That image is too detailed to fit 96 KB even at low quality. Try a simpler picture.");
}

/** Upload a token image and return the https URL to store on chain. */
export async function uploadTokenImage(file: File): Promise<string> {
  const dataUri = await shrink(file);
  const r = await fetch(withBase("/api/token-image"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dataUri }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || typeof j?.url !== "string") throw new Error(j?.error || "The image could not be uploaded.");
  return j.url as string;
}

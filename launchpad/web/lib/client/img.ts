"use client";

// Client-side logo resize → tiny WebP data-URI. Same approach the create page uses:
// contain-fit on a transparent square canvas, WebP (PNG fallback), progressively
// downscaled until it's under the cap (logos ride in on-chain metadata / the prelaunch
// record, so they must be small).
export function resizeImageToDataUrl(file: File, size: number, quality: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (!img.width || !img.height) return reject(new Error("no dimensions"));
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no canvas"));
      const scale = Math.min(size / img.width, size / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      let out = canvas.toDataURL("image/webp", quality);
      if (!out.startsWith("data:image/webp")) out = canvas.toDataURL("image/png");
      resolve(out);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("bad image"));
    };
    img.src = url;
  });
}

/** Resize a logo file to a data-URI under `cap` chars (~1.8KB by default). */
export async function logoFromFile(file: File, cap = 2400): Promise<string> {
  let out = await resizeImageToDataUrl(file, 56, 0.78);
  if (out.length > cap) out = await resizeImageToDataUrl(file, 48, 0.68);
  if (out.length > cap) out = await resizeImageToDataUrl(file, 44, 0.6);
  if (out.length > cap) out = await resizeImageToDataUrl(file, 40, 0.5);
  return out;
}

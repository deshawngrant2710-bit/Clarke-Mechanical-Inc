// Turn a picked File into a proof payload small enough for Firestore.
// Images are resized + JPEG-compressed; PDFs are accepted under a size cap.
const MAX_CHARS = 900_000; // ~ base64 length ceiling (well under Firestore's 1MB doc limit)

// Make a small thumbnail from a full photo that's already loaded (used to slim down
// older job photos that were saved before thumbnails existed).
export function thumbFromDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const s = Math.min(1, 360 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
        const x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(img, 0, 0, c.width, c.height);
        const t = c.toDataURL('image/jpeg', 0.6);
        resolve(t.length < 110000 ? t : null);
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export function fileToProof(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('No file selected'));

    if (file.type === 'application/pdf') {
      const reader = new FileReader();
      reader.onload = () => {
        if (String(reader.result).length > MAX_CHARS) {
          reject(new Error('That PDF is too large (max ~600KB). Please upload a photo, or a smaller/single-page PDF.'));
        } else {
          resolve({ proof: reader.result, proof_type: 'pdf' });
        }
      };
      reader.onerror = () => reject(new Error('Could not read the PDF'));
      reader.readAsDataURL(file);
      return;
    }

    if (!file.type.startsWith('image/')) return reject(new Error('Please upload a photo or PDF'));

    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      const max = 1280;
      if (width > max || height > max) {
        const s = max / Math.max(width, height);
        width = Math.round(width * s);
        height = Math.round(height * s);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      let q = 0.72;
      let data = canvas.toDataURL('image/jpeg', q);
      while (data.length > MAX_CHARS && q > 0.3) {
        q -= 0.12;
        data = canvas.toDataURL('image/jpeg', q);
      }
      // A small thumbnail travels with the photo, so job screens can show it without
      // downloading the full picture (much faster on a weak signal).
      let thumb = null;
      try {
        const ts = 360 / Math.max(width, height);
        const tc = document.createElement('canvas');
        tc.width = Math.max(1, Math.round(width * Math.min(1, ts))); tc.height = Math.max(1, Math.round(height * Math.min(1, ts)));
        const tx = tc.getContext('2d');
        tx.fillStyle = '#fff'; tx.fillRect(0, 0, tc.width, tc.height);
        tx.drawImage(canvas, 0, 0, tc.width, tc.height);
        thumb = tc.toDataURL('image/jpeg', 0.6);
        if (thumb.length > 110000) thumb = null;
      } catch { thumb = null; }
      resolve(thumb ? { proof: data, proof_type: 'image', thumb } : { proof: data, proof_type: 'image' });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image')); };
    img.src = url;
  });
}

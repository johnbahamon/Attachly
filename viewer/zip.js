// Lector de ZIP mínimo: lee el directorio central y descomprime con DecompressionStream
// (nativo del navegador). Soporta "stored" y "deflate", ZIP64 y nombres UTF-8/CP437.

const MAX_ENTRY_BYTES = 200 * 1024 * 1024; // límite por archivo descomprimido

// Caracteres 128–255 de la página de códigos 437 (nombres de ZIP antiguos sin UTF-8).
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

export class ZipError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return new TextDecoder('utf-8').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    let s = '';
    for (const b of bytes) s += b < 128 ? String.fromCharCode(b) : CP437[b - 128];
    return s;
  }
}

/** Lista las entradas del ZIP. */
export function listZip(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length < 22) throw new ZipError('not-zip', 'El archivo no es un ZIP válido.');
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('not-zip', 'El archivo no es un ZIP válido.');

  let count = dv.getUint16(eocd + 10, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
      const z64 = Number(dv.getBigUint64(loc + 8, true));
      if (z64 + 56 <= u8.length && dv.getUint32(z64, true) === 0x06064b50) {
        count = Number(dv.getBigUint64(z64 + 32, true));
        cdOffset = Number(dv.getBigUint64(z64 + 48, true));
      }
    }
  }

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) {
      throw new ZipError('corrupt', 'El ZIP está dañado o incompleto.');
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    let csize = dv.getUint32(p + 20, true);
    let usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true);
    const clen = dv.getUint16(p + 32, true);
    let lho = dv.getUint32(p + 42, true);
    const name = decodeName(u8.subarray(p + 46, p + 46 + nlen), (flags & 0x0800) !== 0);

    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
      let q = p + 46 + nlen;
      const end = q + elen;
      while (q + 4 <= end) {
        const id = dv.getUint16(q, true);
        const size = dv.getUint16(q + 2, true);
        if (id === 0x0001) {
          let r = q + 4;
          if (usize === 0xffffffff) { usize = Number(dv.getBigUint64(r, true)); r += 8; }
          if (csize === 0xffffffff) { csize = Number(dv.getBigUint64(r, true)); r += 8; }
          if (lho === 0xffffffff) { lho = Number(dv.getBigUint64(r, true)); r += 8; }
          break;
        }
        q += 4 + size;
      }
    }

    entries.push({
      name,
      method,
      flags,
      csize,
      usize,
      lho,
      encrypted: (flags & 0x0001) !== 0,
      isDir: name.endsWith('/') || name.endsWith('\\'),
    });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

async function inflateRaw(data, limit) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      throw new ZipError('too-big', 'Un archivo del ZIP es demasiado grande para abrirlo aquí.');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Devuelve los bytes descomprimidos de una entrada. */
export async function readEntry(u8, entry) {
  if (entry.encrypted) throw new ZipError('encrypted', 'Este ZIP está protegido con contraseña.');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const h = entry.lho;
  if (h + 30 > u8.length || dv.getUint32(h, true) !== 0x04034b50) {
    throw new ZipError('corrupt', 'El ZIP está dañado o incompleto.');
  }
  const start = h + 30 + dv.getUint16(h + 26, true) + dv.getUint16(h + 28, true);
  const end = start + entry.csize;
  if (end > u8.length) throw new ZipError('corrupt', 'El ZIP está dañado o incompleto.');
  const data = u8.subarray(start, end);
  if (entry.method === 0) return data.slice();
  if (entry.method === 8) {
    try {
      return await inflateRaw(data, MAX_ENTRY_BYTES);
    } catch (err) {
      if (err instanceof ZipError) throw err;
      throw new ZipError('corrupt', 'No se pudo descomprimir un archivo del ZIP.');
    }
  }
  throw new ZipError('method', `Este ZIP usa un tipo de compresión no compatible (método ${entry.method}).`);
}

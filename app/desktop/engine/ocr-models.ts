import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type OcrTier = 'best' | 'mobile' | 'medium';

interface ModelFile {
  name: string;
  sha256: string;
  size: number;
}

// oar-ocr-core 0.9.1 ModelScope registry.
const files: Record<string, ModelFile> = {
  'pp-ocrv6_medium_det.onnx': { name: 'pp-ocrv6_medium_det.onnx', sha256: 'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1', size: 62032837 },
  'pp-ocrv6_medium_rec.onnx': { name: 'pp-ocrv6_medium_rec.onnx', sha256: '9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba', size: 76554979 },
  'pp-ocrv6_small_det.onnx': { name: 'pp-ocrv6_small_det.onnx', sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e', size: 9880512 },
  'pp-ocrv6_small_rec.onnx': { name: 'pp-ocrv6_small_rec.onnx', sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634', size: 21159378 },
  'pp-ocrv6_tiny_det.onnx': { name: 'pp-ocrv6_tiny_det.onnx', sha256: '193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8', size: 1780590 },
  'pp-ocrv6_tiny_rec.onnx': { name: 'pp-ocrv6_tiny_rec.onnx', sha256: '9ef676d6ed3c88256a2d92c640c44f25b0c40947e111b14b8be8f594091563e6', size: 4462639 },
  'ppocrv6_dict.txt': { name: 'ppocrv6_dict.txt', sha256: 'b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d', size: 74947 },
  'ppocrv6_tiny_dict.txt': { name: 'ppocrv6_tiny_dict.txt', sha256: 'c5cbe34ef40c29c4df07ed012bf96569cb69a2d2a01a07027e9f13cb832bd9cd', size: 27156 },
};

export function normalizeOcrTier(tier: string | null | undefined): OcrTier {
  return tier === 'medium' ? 'medium' : tier === 'mobile' ? 'mobile' : 'best';
}

export function ocrEngineName(tier: string | null | undefined): string {
  const value = normalizeOcrTier(tier);
  return `ppocr-v6-${value === 'medium' ? 'medium' : value === 'mobile' ? 'tiny' : 'small'}`;
}

async function cachedFileMatches(path: string, file: ModelFile): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size !== file.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === file.sha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function ensureFile(directory: string, file: ModelFile): Promise<string> {
  const target = join(directory, file.name);
  if (await cachedFileMatches(target, file)) return target;
  const temporary = join(directory, `.${file.name}.${randomUUID()}.part`);
  const url = new URL('https://www.modelscope.cn/api/v1/models/greatv/oar-ocr/repo');
  url.searchParams.set('Revision', 'master');
  url.searchParams.set('FilePath', file.name);
  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`下载 OCR 模型 ${file.name} 失败：HTTP ${response.status}`);
    const hash = createHash('sha256');
    let size = 0;
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), verify, createWriteStream(temporary, { flags: 'wx' }));
    const digest = hash.digest('hex');
    if (size !== file.size || digest !== file.sha256) throw new Error(`OCR 模型 ${file.name} 完整性校验失败`);
    await rename(temporary, target);
    await writeFile(join(directory, `.${file.name}.sha256`), file.sha256).catch(() => {});
    return target;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function ensureOcrModels(dataDir: string, requestedTier: string): Promise<{ detection: string; recognition: string; dictionary: string; tier: OcrTier; engine: string }> {
  const tier = normalizeOcrTier(requestedTier);
  const size = tier === 'medium' ? 'medium' : tier === 'mobile' ? 'tiny' : 'small';
  const directory = join(dataDir, 'models');
  await mkdir(directory, { recursive: true });
  const detection = await ensureFile(directory, files[`pp-ocrv6_${size}_det.onnx`]);
  const recognition = await ensureFile(directory, files[`pp-ocrv6_${size}_rec.onnx`]);
  const dictionary = await ensureFile(directory, files[tier === 'mobile' ? 'ppocrv6_tiny_dict.txt' : 'ppocrv6_dict.txt']);
  return { detection, recognition, dictionary, tier, engine: ocrEngineName(tier) };
}

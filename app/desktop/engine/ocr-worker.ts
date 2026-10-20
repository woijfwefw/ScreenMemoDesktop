import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../shared/db.js';
import { PpOcr } from './ocr.js';

async function work(): Promise<void> {
  const { dataDir, tier } = workerData as { dataDir: string; tier: string };
  const ocr = await PpOcr.create(dataDir, tier);
  const database = openDatabase(join(dataDir, 'screenmemo.db'));
  try {
    const next = database.prepare("SELECT id, file_path FROM screenshots WHERE ocr_engine IS NULL OR (ocr_engine != ? AND ocr_engine != 'failed') ORDER BY captured_at DESC LIMIT 1");
    const complete = database.prepare('UPDATE screenshots SET ocr_text = ?, ocr_engine = ?, ocr_regions = ? WHERE id = ?');
    const mark = database.prepare('UPDATE screenshots SET ocr_engine = ? WHERE id = ?');
    parentPort?.postMessage({ type: 'ready', engine: ocr.engine });
    for (;;) {
      const frame = next.get(ocr.engine) as { id: number; file_path: string } | undefined;
      if (!frame) {
        await delay(2000);
        continue;
      }
      try {
        const result = await ocr.recognize(join(dataDir, frame.file_path));
        if (result.text.length > 0) complete.run(result.text, ocr.engine, result.regions || null, frame.id);
        else mark.run(ocr.engine, frame.id);
      } catch (error) {
        console.warn(`OCR 识别失败 (${frame.id}): ${error instanceof Error ? error.message : String(error)}`);
        mark.run('failed', frame.id);
      }
      await delay(300);
    }
  } finally {
    database.close();
    await ocr.close();
  }
}

work().catch(error => {
  parentPort?.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
});

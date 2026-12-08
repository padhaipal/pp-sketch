/* istanbul ignore file -- CLI bootstrap, exercised on Railway not in jest */
/**
 * CLI entry for the one-off media-format sweep (`npm run media-format-sweep`).
 * Boots a Nest application context and wires the real DataSource, media
 * bucket and MediaMetaDataService into media-format-sweep.ts. Writes the full
 * report to a timestamped JSON file AND prints it to stdout.
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import * as fs from 'fs';
import { AppModule } from '../app.module';
import { MediaMetaDataService } from '../media-meta-data/media-meta-data.service';
import { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';
import { formatSweepSummary, sweepMediaFormat } from './media-format-sweep';

async function main(): Promise<void> {
  const mode: 'report' | 'execute' = process.argv.includes('--execute')
    ? 'execute'
    : 'report';

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['warn', 'error'],
  });
  try {
    const dataSource = app.get(DataSource);
    const mediaService = app.get(MediaMetaDataService);
    const bucket = app.get(MediaBucketService);
    const generatedAt = new Date().toISOString();
    const report = await sweepMediaFormat(
      {
        query: (sql, params) => dataSource.query(sql, params),
        getBuffer: (key) => bucket.getBuffer(key),
        markMediaFailed: (id, failure) =>
          mediaService.markMediaFailed(id, failure),
        markRolledBack: (id) => mediaService.markRolledBack(id),
        log: (message) => console.log(message),
      },
      mode,
      generatedAt,
    );
    const file = `media-format-sweep-${mode}-${generatedAt.replace(/[:.]/g, '-')}.json`;
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(formatSweepSummary(report));
    console.log('\n' + JSON.stringify(report, null, 2));
    console.log(`\nReport written to ${file}`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

// TEMPORARY(field-worker): the temporary worker dashboard's whole backend.
// To remove: delete this folder, the lines tagged TEMPORARY(field-worker) in
// app.module.ts and interfaces/database/data-source.ts, and drop the
// field_worker_records table with a new migration (keep the old one).
import { Module } from '@nestjs/common';
import { GeoEntityModule } from '../geo-entities/geo-entity.module';
import { FieldWorkerController } from './field-worker.controller';
import { FieldWorkerService } from './field-worker.service';

@Module({
  imports: [GeoEntityModule],
  controllers: [FieldWorkerController],
  providers: [FieldWorkerService],
})
export class FieldWorkerModule {}

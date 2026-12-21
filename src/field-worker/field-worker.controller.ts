// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { isUuid } from '../auth/viewer';
import { validateGeoEntityId } from '../geo-entities/geo-entity.dto';
import {
  FIELD_WORKER_RECORD_KINDS,
  FieldWorkerContactsResponse,
  FieldWorkerRecordKind,
  FieldWorkerRecordsResponse,
  RECORDS_DEFAULT_DAYS,
  RECORDS_MAX_DAYS,
  SaveFieldWorkerRecordsDto,
} from './field-worker.dto';
import { FieldWorkerService } from './field-worker.service';

const DAY_MS = 24 * 60 * 60 * 1000;

// Reached only through pp-dashboard, which decides who may call what:
//   contacts      — admin + dev, through /api/proxy
//   POST records  — admin + dev, through /field-worker/api/records, which
//                   sets worker_user_id from the session
//   GET records   — dev only through /api/proxy (left off its admin
//                   allowlist); a worker reads just their own decisions
//                   through /field-worker/api/records
// NEVER add these paths to the proxy's PUBLIC_ALLOWED list.
@ApiTags('field-worker')
@Controller('field-worker')
export class FieldWorkerController {
  constructor(private readonly service: FieldWorkerService) {}

  @Get('contacts')
  @Header('Cache-Control', 'private, no-store')
  async contacts(
    @Query('geo_entity_id') blockId?: string,
  ): Promise<FieldWorkerContactsResponse> {
    return this.service.contacts(validateGeoEntityId(blockId));
  }

  @Post('records')
  @HttpCode(200)
  async save(
    @Body() body: SaveFieldWorkerRecordsDto,
  ): Promise<{ saved: number }> {
    return this.service.saveRecords(body.worker_user_id, body.records);
  }

  @Get('records')
  @Header('Cache-Control', 'private, no-store')
  async records(
    @Query('worker_user_id') workerUserId?: string,
    @Query('kind') kind?: string,
    @Query('from') fromRaw?: string,
    @Query('to') toRaw?: string,
  ): Promise<FieldWorkerRecordsResponse> {
    if (workerUserId && !isUuid(workerUserId)) {
      throw new BadRequestException('worker_user_id must be a uuid');
    }
    if (
      kind &&
      !(FIELD_WORKER_RECORD_KINDS as readonly string[]).includes(kind)
    ) {
      throw new BadRequestException(
        `kind must be one of: ${FIELD_WORKER_RECORD_KINDS.join(', ')}`,
      );
    }
    const to = parseDate('to', toRaw) ?? new Date(Date.now() + DAY_MS);
    const from =
      parseDate('from', fromRaw) ??
      new Date(to.getTime() - (RECORDS_DEFAULT_DAYS + 1) * DAY_MS);
    if (from >= to) throw new BadRequestException('from must be before to');
    if (to.getTime() - from.getTime() > RECORDS_MAX_DAYS * DAY_MS) {
      throw new BadRequestException(
        `the range may not exceed ${RECORDS_MAX_DAYS} days`,
      );
    }
    return this.service.listRecords({
      workerUserId: workerUserId || null,
      kind: (kind as FieldWorkerRecordKind) || null,
      from,
      to,
    });
  }
}

function parseDate(label: string, raw?: string): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (isNaN(d.getTime())) {
    throw new BadRequestException(`${label} must be an ISO date`);
  }
  return d;
}

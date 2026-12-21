// TEMPORARY(field-worker): part of the temporary worker dashboard.
// Remove when that feature is removed (pp-dashboard /field-worker).
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AppDataSource } from '../interfaces/database/data-source';
import { FieldWorkerController } from './field-worker.controller';
import { SaveFieldWorkerRecordsDto } from './field-worker.dto';
import { FieldWorkerRecordEntity } from './field-worker-record.entity';
import type { FieldWorkerService } from './field-worker.service';

const ID = '11111111-1111-4111-8111-111111111111';

function make() {
  const service = {
    contacts: jest.fn().mockResolvedValue('contacts'),
    saveRecords: jest.fn().mockResolvedValue({ saved: 1 }),
    listRecords: jest.fn().mockResolvedValue('records'),
  };
  return {
    service,
    controller: new FieldWorkerController(
      service as unknown as FieldWorkerService,
    ),
  };
}

describe('wiring', () => {
  it('is registered in AppModule and the data source', () => {
    // read as text: AppModule pulls in ESM packages Jest cannot load
    const app = readFileSync(join(__dirname, '../app.module.ts'), 'utf8');
    expect(app).toMatch(/imports: \[[^\]]*FieldWorkerModule,/);
    expect(AppDataSource.options.entities).toContain(FieldWorkerRecordEntity);
  });
});

describe('FieldWorkerController', () => {
  it('needs a uuid block', async () => {
    const { controller, service } = make();
    await expect(controller.contacts(undefined)).rejects.toThrow(
      BadRequestException,
    );
    await controller.contacts(ID);
    expect(service.contacts).toHaveBeenCalledWith(ID);
  });

  it('saves for the worker in the body', async () => {
    const { controller, service } = make();
    await controller.save({ worker_user_id: ID, records: [] });
    expect(service.saveRecords).toHaveBeenCalledWith(ID, []);
  });

  it('defaults to every worker and the last week', async () => {
    const { controller, service } = make();
    await controller.records();
    const [options] = service.listRecords.mock.calls[0] as [
      { workerUserId: null; kind: null; from: Date; to: Date },
    ];
    expect(options).toMatchObject({ workerUserId: null, kind: null });
    expect(options.to.getTime() - options.from.getTime()).toBe(8 * 86_400_000);
  });

  it('passes the filters on', async () => {
    const { controller, service } = make();
    await controller.records(ID, 'decision', '2026-12-01', '2026-12-08');
    expect(service.listRecords).toHaveBeenCalledWith({
      workerUserId: ID,
      kind: 'decision',
      from: new Date('2026-12-01'),
      to: new Date('2026-12-08'),
    });
  });

  it.each([
    ['worker', ['nope']],
    ['kind', [ID, 'nope']],
    ['date', [ID, 'click', 'nope']],
    ['order', [ID, 'click', '2026-12-08', '2026-12-01']],
    ['range', [ID, 'click', '2026-01-01', '2026-12-01']],
  ])('rejects a bad %s', async (_label, args) => {
    const { controller } = make();
    await expect(
      controller.records(...(args as [string, string])),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('SaveFieldWorkerRecordsDto', () => {
  const errors = async (record: object) =>
    validate(
      plainToInstance(SaveFieldWorkerRecordsDto, {
        worker_user_id: ID,
        records: [
          {
            record_id: 'a',
            kind: 'click',
            payload: {},
            occurred_at: '2026-12-21T10:00:00.000Z',
            ...record,
          },
        ],
      }),
    );

  it('accepts a record as the browser sends it', async () => {
    expect(await errors({})).toHaveLength(0);
  });

  it.each([
    { kind: 'other' },
    { payload: 'text' },
    { occurred_at: 'today' },
    { record_id: '' },
  ])('rejects %j', async (bad) => {
    expect(await errors(bad)).toHaveLength(1);
  });
});

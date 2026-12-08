import {
  inspectMediaFormat,
  isCheckedMediaType,
  summariseFormatResult,
} from './media-format.validator';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  Res,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UseInterceptors,
  UploadedFiles,
} from '@nestjs/common';
import type { Response } from 'express';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiConsumes, ApiResponse, ApiBody } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MediaMetaDataEntity } from './media-meta-data.entity';
import { MediaMetaDataService } from './media-meta-data.service';
import { passagesCsv } from './passages-csv';
import { MediaMetadataCoverageService } from './media-metadata-coverage.service';
import { MediaBucketService } from '../interfaces/media-bucket/outbound/outbound.service';
import { PiiAccessService } from '../users/pii-access.service';
import { ANONYMOUS, Viewer, type ViewerContext } from '../auth/viewer';
import {
  validateCreateHeygenMediaOptions,
  validateCreateElevenlabsMediaOptions,
  validateUploadStaticMediaItems,
  assertValidStaticMediaFile,
  assertValidMediaType,
  assertValidMediaSource,
  assertValidMediaStatus,
  DashboardTranscriptResponse,
  DeleteResponse,
  MediaMetadataCoverageResponse,
  MediaItemResponse,
} from './media-meta-data.dto';
import { v4 as uuid } from 'uuid';
import { context, trace } from '@opentelemetry/api';
import {
  startRootSpan,
  injectCarrier,
  injectCarrierFromContext,
} from '../otel/otel';

@ApiTags('media-meta-data')
@Controller('media-meta-data')
export class MediaMetaDataController {
  constructor(
    private readonly mediaMetaDataService: MediaMetaDataService,
    private readonly coverageService: MediaMetadataCoverageService,
    private readonly mediaBucket: MediaBucketService,
    @InjectRepository(MediaMetaDataEntity)
    private readonly mediaRepo: Repository<MediaMetaDataEntity>,
    private readonly piiAccess: PiiAccessService,
  ) {}

  @Get('coverage')
  async getCoverage(): Promise<MediaMetadataCoverageResponse> {
    return this.coverageService.getCoverage();
  }

  @Get('by-state-transition-id')
  async listByStateTransitionId(
    @Query('state_transition_id') stid: string,
  ): Promise<MediaItemResponse[]> {
    if (!stid || typeof stid !== 'string') {
      throw new BadRequestException('state_transition_id query param required');
    }
    const rows = await this.mediaRepo.find({
      where: { state_transition_id: stid, rolled_back: false },
      order: { created_at: 'ASC' },
    });
    return rows.map((row) => this.toMediaItemResponse(row));
  }

  private toMediaItemResponse(row: MediaMetaDataEntity): MediaItemResponse {
    const gen = row.generation_request_json as {
      script_text?: string;
    } | null;
    const details = row.media_details as {
      mime_type?: string;
      sendable?: unknown;
    } | null;
    return {
      id: row.id,
      media_type: row.media_type,
      source: row.source,
      status: row.status,
      created_at: row.created_at,
      state_transition_id: row.state_transition_id,
      text: row.text ?? null,
      has_content: !!row.s3_key,
      content_mime: details?.mime_type ?? null,
      generation_script: gen?.script_text ?? null,
      wa_media_url: row.wa_media_url,
      sendable: details?.sendable !== false,
    };
  }

  // Paginated distinct comprehension stids for the dashboard's bottom table
  // (thousands of passages eventually — never unbounded).
  @Get('comprehension-stids')
  async listComprehensionStids(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.mediaMetaDataService.listComprehensionStids({
      limit: limit !== undefined ? parseInt(limit, 10) : undefined,
      offset: offset !== undefined ? parseInt(offset, 10) : undefined,
    });
  }

  // Grouped media counts for a whole stid family (suffix match) — one call
  // for e.g. all 203 `…-wpm-reading-speed` rows. Declared before @Get(':id')
  // so the literal path is never captured as an id.
  @Get('stid-counts')
  async getStidCounts(@Query('suffix') suffix?: string) {
    return this.mediaMetaDataService.getStidCountsBySuffix(suffix);
  }

  // Live passage counts per (level, passage_type, question_type) for the
  // dashboard's seeding counters. Declared before @Get(':id').
  @Get('passage-stats')
  async getPassageStats() {
    return this.mediaMetaDataService.getPassageStats();
  }

  // Paginated passage search (text substring + type filters) for the
  // dashboard. Declared before @Get(':id').
  @Get('passages')
  async searchPassages(
    @Query('q') q?: string,
    @Query('passage_type') passageType?: string,
    @Query('level') level?: string,
    @Query('question_type') questionType?: string,
    @Query('media_type') mediaType?: string,
    @Query('created_after') createdAfter?: string,
    @Query('created_before') createdBefore?: string,
    @Query('quality') quality?: string,
    @Query('judge') judge?: string,
    @Query('solvability') solvability?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.mediaMetaDataService.searchPassages({
      q,
      passage_type: passageType,
      level: level !== undefined ? parseInt(level, 10) : undefined,
      question_type: questionType,
      media_type: mediaType,
      created_after: createdAfter,
      created_before: createdBefore,
      quality,
      judge,
      solvability,
      limit: limit !== undefined ? parseInt(limit, 10) : undefined,
      offset: offset !== undefined ? parseInt(offset, 10) : undefined,
    });
  }

  // Every passage family as CSV, one line per question (dashboard "Download
  // CSV"). Small enough to build in memory. Declared before @Get(':id').
  @Get('passages.csv')
  async passagesCsv(@Res() res: Response): Promise<void> {
    const rows =
      await this.mediaMetaDataService.listPassageQuestionsForExport();
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set(
      'Content-Disposition',
      'attachment; filename="reading-passages.csv"',
    );
    res.send(passagesCsv(rows));
  }

  // Recent gate-failed generations (soft-deleted question rows carrying
  // media_details.gate_failure) for the dashboard's read-only "Filter
  // failures" list.
  @Get('generation-failures')
  async listGenerationFailures(@Query('limit') limit?: string) {
    return this.mediaMetaDataService.listGenerationFailures({
      limit: limit !== undefined ? parseInt(limit, 10) : undefined,
    });
  }

  // Declared before @Delete(':id') so 'by-state-transition-id' is not
  // captured as an id.
  @Delete('by-state-transition-id')
  async deleteByStateTransitionId(
    @Query('state_transition_id') stid: string,
  ): Promise<{ deleted: number }> {
    if (!stid || typeof stid !== 'string') {
      throw new BadRequestException('state_transition_id query param required');
    }
    return this.mediaMetaDataService.deleteByStateTransitionId(stid);
  }

  // Synchronous seeding endpoint (no queue): LLM generation → validation →
  // passage-judge gate → zero-context solvability filter (narrative
  // R1.2/R1.3 only) → entity tree insert (one passage, one question). Slow
  // by nature: gate calls are paced 2s apart (Sarvam rate limit) — 10 valid
  // judge runs over ≤14 calls, then 24 valid solvability runs over ≤50
  // calls, ~1-2.5 min per gated item; the dashboard sends one generation
  // per request and shows the outcome.
  @Post('llm-generate')
  @HttpCode(HttpStatus.OK)
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        provider: { type: 'string' },
        model: { type: 'string' },
        messages: { type: 'array' },
      },
    },
  })
  @ApiResponse({ status: 200 })
  async llmGenerate(@Body() body: unknown) {
    const span = startRootSpan('llm-generate-controller');
    try {
      const ctxWithSpan = trace.setSpan(context.active(), span);
      return await context.with(ctxWithSpan, () =>
        this.mediaMetaDataService.createLlmGeneratedMedia(
          body,
          injectCarrierFromContext(ctxWithSpan),
        ),
      );
    } finally {
      span.end();
    }
  }

  // Hand-written passage family (one CSV row from the dashboard upload) →
  // the same content validation, quality/judge/solvability gates, insert
  // and TTS as llm-generate; only the LLM call is replaced. Same latency
  // (~1-2.5 min per gated item), so the dashboard sends one row per request.
  @Post('manual-passage')
  @HttpCode(HttpStatus.OK)
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        passage: { type: 'object' },
        question: { type: 'object' },
        filename: { type: 'string' },
        row: { type: 'number' },
      },
    },
  })
  @ApiResponse({ status: 200 })
  async manualPassage(@Body() body: unknown) {
    const span = startRootSpan('manual-passage-controller');
    try {
      const ctxWithSpan = trace.setSpan(context.active(), span);
      return await context.with(ctxWithSpan, () =>
        this.mediaMetaDataService.createManualPassageMedia(
          body,
          injectCarrierFromContext(ctxWithSpan),
        ),
      );
    } finally {
      span.end();
    }
  }

  @Delete(':id')
  async deleteMedia(@Param('id') id: string): Promise<DeleteResponse> {
    await this.mediaMetaDataService.markRolledBack(id);
    return { deleted: true };
  }

  // Reversible per-row opt-out from random selection (media_details.sendable).
  // Unlike DELETE this keeps S3 + children intact. uuid guard so a literal
  // path can never reach it.
  @Patch(':id')
  async setSendable(
    @Param('id') id: string,
    @Body() body: { sendable?: unknown },
  ): Promise<{ id: string; sendable: boolean }> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      throw new BadRequestException('id must be a uuid');
    }
    if (typeof body?.sendable !== 'boolean') {
      throw new BadRequestException('sendable (boolean) required');
    }
    await this.mediaMetaDataService.setSendable(id, body.sendable);
    return { id, sendable: body.sendable };
  }

  // A student's recording plays for their referring teacher, for every
  // official above that teacher in the hierarchy (block, district, state,
  // country) and for staff — PiiAccessService.canHear; anyone else gets 403.
  // Generated media (no user_id) is not personal and plays for every
  // authenticated caller.
  @Get(':id/audio')
  async getAudio(
    @Param('id') id: string,
    @Res() res: Response,
    @Viewer() viewer: ViewerContext = ANONYMOUS,
  ) {
    const media = await this.mediaRepo.findOneBy({ id });
    if (!media || !media.s3_key) {
      throw new NotFoundException('Media not found or no audio available');
    }
    if (
      media.user_id &&
      !(await this.piiAccess.canHear(viewer, media.user_id))
    ) {
      throw new ForbiddenException(
        "This recording is only available to the student's teacher and the officials above them",
      );
    }
    const { buffer, content_type } = await this.mediaBucket.getBuffer(
      media.s3_key,
    );
    res.set('Content-Type', content_type);
    res.set('Content-Length', buffer.length.toString());
    res.send(buffer);
  }

  // Single media row by id, for the dashboard's read-only views (e.g. the
  // comprehension modal fetching the passage row, which carries no stid —
  // its id is the `…-sentence-comprehension` prefix). Declared after every
  // named @Get so ':id' cannot capture 'coverage' etc.; the uuid guard is a
  // second line of defense against that.
  @Get(':id')
  async getMedia(@Param('id') id: string): Promise<MediaItemResponse> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      throw new BadRequestException('id must be a uuid');
    }
    const row = await this.mediaRepo.findOneBy({ id, rolled_back: false });
    if (!row) {
      throw new NotFoundException('Media not found');
    }
    return this.toMediaItemResponse(row);
  }

  @Post('heygen-generate')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBody({
    schema: { type: 'object', properties: { items: { type: 'array' } } },
  })
  @ApiResponse({ status: 202 })
  async generateHeygenMedia(@Body() body: unknown) {
    const validated = validateCreateHeygenMediaOptions(body);
    const span = startRootSpan('heygen-generate-controller');
    try {
      // Use injectCarrierFromContext so any W3C Baggage on the active
      // context (e.g. padhaipal.load_test=true propagated from the
      // upstream caller) flows into the job carrier — required for the
      // ElevenLabs/HeyGen processors' load-test stub to actually fire.
      const ctxWithSpan = trace.setSpan(context.active(), span);
      const entities = await this.mediaMetaDataService.createHeygenMedia(
        validated,
        injectCarrierFromContext(ctxWithSpan),
      );
      return { created: entities.length, entities };
    } finally {
      span.end();
    }
  }

  @Post('elevenlabs-generate')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBody({
    schema: { type: 'object', properties: { items: { type: 'array' } } },
  })
  @ApiResponse({ status: 202 })
  async generateElevenlabsMedia(@Body() body: unknown) {
    const validated = validateCreateElevenlabsMediaOptions(body);
    const span = startRootSpan('elevenlabs-generate-controller');
    try {
      const ctxWithSpan = trace.setSpan(context.active(), span);
      const entities = await this.mediaMetaDataService.createElevenlabsMedia(
        validated,
        injectCarrierFromContext(ctxWithSpan),
      );
      return { created: entities.length, entities };
    } finally {
      span.end();
    }
  }

  @Post('upload-static')
  @HttpCode(HttpStatus.CREATED)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'string',
          description:
            'JSON array of items, e.g. [{"state_transition_id":"x","media_type":"image"}]',
        },
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
          description: 'One file per non-text item, matched in order',
        },
      },
      required: ['items', 'files'],
    },
  })
  @ApiResponse({ status: 201 })
  @UseInterceptors(FilesInterceptor('files', 50))
  async uploadStaticMedia(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() body: Record<string, unknown>,
  ) {
    // Parse items from form field
    let rawItems: unknown;
    try {
      rawItems =
        typeof body.items === 'string' ? JSON.parse(body.items) : body.items;
    } catch {
      throw new BadRequestException('items must be valid JSON');
    }

    const validatedItems = validateUploadStaticMediaItems(rawItems);

    // Files are matched in order to non-text items only.
    const nonTextCount = validatedItems.filter(
      (item) => item.media_type !== 'text',
    ).length;
    const fileList = files ?? [];
    if (fileList.length !== nonTextCount) {
      throw new BadRequestException(
        `files length (${fileList.length}) must equal number of non-text items (${nonTextCount})`,
      );
    }
    // Cheap label/size checks first, then open every file and check its
    // bytes are something WhatsApp can deliver (colour space, codec, …).
    // Every problem in every file is reported in one 400 so the uploader can
    // fix the whole batch at once.
    const formatErrors: string[] = [];
    for (let i = 0; i < fileList.length; i++) {
      const { media_type } = assertValidStaticMediaFile(fileList[i], i);
      if (!isCheckedMediaType(media_type)) continue;
      const result = await inspectMediaFormat(
        fileList[i].buffer,
        fileList[i].mimetype,
        media_type,
      );
      if (!result.ok) {
        formatErrors.push(
          `files[${i}] "${fileList[i].originalname}": ${summariseFormatResult(result)}`,
        );
      }
    }
    if (formatErrors.length > 0) {
      throw new BadRequestException(
        `WhatsApp cannot deliver ${formatErrors.length} file(s). ${formatErrors.join(' | ')}`,
      );
    }

    const span = startRootSpan('upload-static-controller');
    try {
      const result = await this.mediaMetaDataService.uploadStaticMedia(
        files,
        validatedItems,
        injectCarrier(span),
      );
      return result;
    } finally {
      span.end();
    }
  }

  // wabot reports that WhatsApp accepted this media's upload but keeps
  // failing to deliver it (status 131053 "Media upload error"). wabot counts
  // the failures and only calls once its threshold is crossed (≥ 2 distinct
  // users and ≥ 3 failures), so a single call takes the row out of service.
  // Idempotent: a row that is already failed / rolled back is left alone.
  // The wabot key may reach this route (auth/api-keys.ts CALLER_ROUTES).
  @Post(':id/delivery-rejected')
  @HttpCode(HttpStatus.OK)
  async reportDeliveryRejected(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ): Promise<{ status: 'failed' | 'unchanged' }> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      )
    ) {
      throw new BadRequestException('id must be a uuid');
    }
    const code = Number(body?.code);
    const failures = Number(body?.failures);
    const users = Number(body?.users);
    if (![code, failures, users].every((n) => Number.isInteger(n) && n > 0)) {
      throw new BadRequestException(
        'code, failures and users must be positive integers',
      );
    }
    const detail =
      typeof body.detail === 'string' ? body.detail.slice(0, 500) : undefined;

    const row = await this.mediaRepo.findOneBy({ id });
    if (!row) throw new NotFoundException('Media not found');
    if (row.rolled_back || row.status === 'failed') {
      return { status: 'unchanged' };
    }
    await this.mediaMetaDataService.markMediaFailed(id, {
      source: 'delivery-rejected',
      reasons: [
        `WhatsApp could not deliver it (error ${code}${detail ? `: ${detail}` : ''}) — ${failures} failed sends across ${users} users`,
      ],
      details: { code, failures, users, ...(detail && { detail }) },
    });
    return { status: 'failed' };
  }

  @Post(':id/dashboard-transcript')
  @HttpCode(HttpStatus.CREATED)
  async createDashboardTranscript(
    @Param('id') id: string,
    @Body() body: { text: string },
  ): Promise<DashboardTranscriptResponse> {
    if (!body.text?.trim()) throw new BadRequestException('text required');

    const parent = await this.mediaRepo.findOneBy({ id });
    if (!parent) throw new NotFoundException('Media not found');

    const existing = await this.mediaRepo.findOneBy({
      input_media_id: id,
      source: 'dashboard',
      media_type: 'text',
    });
    if (existing)
      throw new BadRequestException('Dashboard transcript already exists');

    assertValidMediaType('text');
    assertValidMediaSource('dashboard');
    assertValidMediaStatus('ready');

    const entity = this.mediaRepo.create({
      id: uuid(),
      media_type: 'text',
      source: 'dashboard',
      status: 'ready',
      text: body.text.trim(),
      input_media_id: id,
      user_id: parent.user_id,
      rolled_back: false,
    });
    const saved = await this.mediaRepo.save(entity);
    return {
      id: saved.id,
      text: saved.text,
      source: saved.source,
      input_media_id: saved.input_media_id,
      user_id: saved.user_id,
      created_at: saved.created_at,
    };
  }

  @Patch(':id/dashboard-transcript')
  async updateDashboardTranscript(
    @Param('id') id: string,
    @Body() body: { text: string },
  ): Promise<DashboardTranscriptResponse> {
    if (!body.text?.trim()) throw new BadRequestException('text required');

    const transcript = await this.mediaRepo.findOneBy({
      input_media_id: id,
      source: 'dashboard',
      media_type: 'text',
    });
    if (!transcript)
      throw new NotFoundException('Dashboard transcript not found');

    transcript.text = body.text.trim();
    const saved = await this.mediaRepo.save(transcript);
    return {
      id: saved.id,
      text: saved.text,
      source: saved.source,
      input_media_id: saved.input_media_id,
      user_id: saved.user_id,
      created_at: saved.created_at,
    };
  }

  @Delete(':id/dashboard-transcript')
  async deleteDashboardTranscript(
    @Param('id') id: string,
  ): Promise<DeleteResponse> {
    const transcript = await this.mediaRepo.findOneBy({
      input_media_id: id,
      source: 'dashboard',
      media_type: 'text',
    });
    if (!transcript)
      throw new NotFoundException('Dashboard transcript not found');

    await this.mediaRepo.remove(transcript);
    return { deleted: true };
  }
}

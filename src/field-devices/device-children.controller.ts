import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  type DeviceChildrenResponse,
  ImportChildrenDto,
  type ImportChildrenResponse,
  LinkHomeDto,
} from './device-children.dto';
import { DeviceChildrenService } from './device-children.service';
import type { HomeNumberOutcome } from './device-commands';

// The onboarding console's "Children on this phone" panel. Dashboard badge
// only (ApiKeyGuard); its proxy lets dev and admin sessions through.
@ApiTags('device-children')
@Controller('device-children')
export class DeviceChildrenController {
  constructor(private readonly service: DeviceChildrenService) {}

  @Get(':deviceId')
  overview(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ): Promise<DeviceChildrenResponse> {
    return this.service.overview(deviceId);
  }

  @Post(':deviceId/import')
  @HttpCode(HttpStatus.OK)
  importChildren(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @Body() body: ImportChildrenDto,
  ): Promise<ImportChildrenResponse> {
    return this.service.importChildren(deviceId, body);
  }

  @Post(':deviceId/:childId/link-home')
  @HttpCode(HttpStatus.OK)
  linkHome(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @Param('childId', ParseUUIDPipe) childId: string,
    @Body() body: LinkHomeDto,
  ): Promise<{ child_id: string; home: HomeNumberOutcome }> {
    return this.service.linkHome(
      deviceId,
      childId,
      body.home_phone,
      body.join === true,
    );
  }

  @Delete(':deviceId/:childId')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @Param('childId', ParseUUIDPipe) childId: string,
  ): Promise<void> {
    return this.service.remove(deviceId, childId);
  }
}

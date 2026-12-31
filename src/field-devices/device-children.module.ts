import { Module } from '@nestjs/common';
import { UserModule } from '../users/user.module';
import { DeviceChildrenController } from './device-children.controller';
import { DeviceChildrenService } from './device-children.service';

@Module({
  imports: [UserModule],
  controllers: [DeviceChildrenController],
  providers: [DeviceChildrenService],
  exports: [DeviceChildrenService],
})
export class DeviceChildrenModule {}

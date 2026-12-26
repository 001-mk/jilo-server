import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity.js';
import { AdminContentController, ContentController } from './content.controller.js';
import { Banner, Blog, BlogComment, Enquiry } from './content.entities.js';
import { ContentService } from './content.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Blog, BlogComment, Banner, Enquiry, User])],
  controllers: [ContentController, AdminContentController],
  providers: [ContentService],
})
export class ContentModule {}

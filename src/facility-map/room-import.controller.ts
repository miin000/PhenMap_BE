import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { EditorActor } from './editor-auth.guard.js';
import { CurrentEditorActor, EditorAuthGuard } from './editor-auth.guard.js';
import { RoomImportService } from './room-import.service.js';

type UploadedWorkbook = { originalname: string; buffer: Buffer; size: number; mimetype: string };

@ApiTags('Room Import')
@ApiBearerAuth()
@Controller('import/rooms')
@UseGuards(EditorAuthGuard)
export class RoomImportController {
  constructor(private readonly service: RoomImportService) {}

  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Stage room rows, adjacent groups and review notes from the Excel workbook' })
  async upload(
    @UploadedFile() file: UploadedWorkbook | undefined,
    @CurrentEditorActor() actor: EditorActor,
  ) {
    requirePermission(actor, 'import.confirm');
    if (!file?.buffer?.length) throw new BadRequestException('Upload the Excel workbook in the file field.');
    return this.service.importWorkbook(file.originalname, file.buffer, actor);
  }

  @Get()
  @ApiOperation({ summary: 'List staged room import batches' })
  list(@CurrentEditorActor() actor: EditorActor) {
    requirePermission(actor, 'import.confirm');
    return this.service.listBatches();
  }

  @Get(':batchId')
  @ApiOperation({ summary: 'Review room, group and verification rows for a batch' })
  get(@Param('batchId') batchId: string, @CurrentEditorActor() actor: EditorActor) {
    requirePermission(actor, 'import.confirm');
    return this.service.getBatch(batchId);
  }

  @Patch(':batchId/rows/:rowId')
  @ApiOperation({ summary: 'Correct and confirm or reject one staged import row' })
  update(
    @Param('batchId') batchId: string,
    @Param('rowId') rowId: string,
    @Body() body: { status?: 'confirmed' | 'rejected'; corrections?: Record<string, unknown> },
    @CurrentEditorActor() actor: EditorActor,
  ) {
    requirePermission(actor, 'import.confirm');
    return this.service.updateRow(batchId, rowId, body, actor);
  }

  @Post(':batchId/confirm')
  @ApiOperation({ summary: 'Confirm selected staged rows or all rows in a batch' })
  confirm(
    @Param('batchId') batchId: string,
    @Body() body: { confirm_all?: boolean; row_ids?: string[] },
    @CurrentEditorActor() actor: EditorActor,
  ) {
    requirePermission(actor, 'import.confirm');
    return this.service.confirmBatch(batchId, body, actor);
  }
}

function requirePermission(actor: EditorActor, permission: string) {
  if (!actor.permissions.includes(permission)) {
    throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${permission}` });
  }
}

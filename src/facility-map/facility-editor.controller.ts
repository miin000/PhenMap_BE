import { Body, Controller, ForbiddenException, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { EditorActor } from './editor-auth.guard.js';
import { CurrentEditorActor, EditorAuthGuard } from './editor-auth.guard.js';
import { FacilityEditorService, type DraftInput } from './facility-editor.service.js';

@ApiTags('Facility Editor')
@ApiBearerAuth()
@Controller('editor')
@UseGuards(EditorAuthGuard)
export class FacilityEditorController {
  constructor(private readonly service: FacilityEditorService) {}

  @Get('buildings')
  @ApiOperation({ summary: 'List active building and floor editor records' })
  listBuildings(@CurrentEditorActor() actor: EditorActor) {
    requireAny(actor, ['geometry.edit', 'layout.edit']);
    return this.service.listBuildings();
  }

  @Get('buildings/:id/impact')
  @ApiOperation({ summary: 'Show the records affected by archiving a building' })
  buildingImpact(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    requireAny(actor, ['geometry.edit', 'layout.edit']);
    return this.service.getImpact('building', id);
  }

  @Get('floors/:id/impact')
  @ApiOperation({ summary: 'Show the records affected by archiving a floor' })
  floorImpact(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    requireAny(actor, ['geometry.edit', 'layout.edit']);
    return this.service.getImpact('floor', id);
  }

  @Post('change-sets')
  @ApiOperation({ summary: 'Create a protected draft for a building or floor edit' })
  createDraft(@Body() body: DraftInput, @CurrentEditorActor() actor: EditorActor) {
    return this.service.createDraft(body, actor);
  }

  @Post('change-sets/:id/publish')
  @ApiOperation({ summary: 'Validate and publish a draft as a new dataset version' })
  publish(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.publish(id, actor);
  }
}

function requireAny(actor: EditorActor, permissions: string[]) {
  if (!permissions.some((permission) => actor.permissions.includes(permission))) {
    throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: 'The signed editor token does not have a read permission for these records.' });
  }
}

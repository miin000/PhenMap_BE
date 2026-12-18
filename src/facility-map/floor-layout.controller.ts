import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentEditorActor, EditorAuthGuard, type EditorActor } from './editor-auth.guard.js';
import { FloorLayoutService, type BuildingLayoutConfigPayload, type FloorLayoutPayload } from './floor-layout.service.js';

@ApiTags('Floor Layout Editor')
@ApiBearerAuth()
@Controller('editor')
@UseGuards(EditorAuthGuard)
export class FloorLayoutController {
  constructor(private readonly service: FloorLayoutService) {}

  @Get('floors/:floorId/layout')
  @ApiOperation({ summary: 'Load the current local-metre floor layout and editor rules' })
  getLayout(@Param('floorId') floorId: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.getLayout(floorId, actor);
  }

  @Patch('buildings/:buildingId/layout-config')
  @ApiOperation({ summary: 'Update measured floor-layout defaults with config.edit permission' })
  updateBuildingConfig(@Param('buildingId') buildingId: string, @Body() body: BuildingLayoutConfigPayload, @CurrentEditorActor() actor: EditorActor) {
    return this.service.updateBuildingConfig(buildingId, body, actor);
  }

  @Post('floors/:floorId/change-sets')
  @ApiOperation({ summary: 'Create a floor layout draft with an expected layout version' })
  createDraft(@Param('floorId') floorId: string, @Body() body: FloorLayoutPayload, @CurrentEditorActor() actor: EditorActor) {
    return this.service.createDraft(floorId, body, actor);
  }

  @Get('floor-layout/change-sets/:id/layout')
  @ApiOperation({ summary: 'Load a saved floor layout draft' })
  getDraft(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.getDraft(id, actor);
  }

  @Delete('floor-layout/change-sets/:id')
  @ApiOperation({ summary: 'Discard an unpublished floor layout draft' })
  discardDraft(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.discardDraft(id, actor);
  }

  @Patch('floor-layout/change-sets/:id/layout')
  @ApiOperation({ summary: 'Save a floor layout draft using its expected version' })
  saveDraft(@Param('id') id: string, @Body() body: FloorLayoutPayload, @CurrentEditorActor() actor: EditorActor) {
    return this.service.saveDraft(id, body, actor);
  }

  @Post('floor-layout/change-sets/:id/validate')
  @ApiOperation({ summary: 'Recheck layout rules on the server' })
  validateDraft(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.validateDraft(id, actor);
  }

  @Post('floor-layout/change-sets/:id/publish')
  @ApiOperation({ summary: 'Revalidate and publish a room layout and versioned map dataset' })
  publishDraft(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.publishDraft(id, actor);
  }
}

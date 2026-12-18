import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentEditorActor, EditorAuthGuard, type EditorActor } from './editor-auth.guard.js';
import { AssetManagementService, type AssetTypeInput } from './asset-management.service.js';

@ApiTags('Asset Library')
@ApiBearerAuth()
@Controller('editor/assets')
@UseGuards(EditorAuthGuard)
export class AssetManagementController {
  constructor(private readonly service: AssetManagementService) {}

  @Get('types')
  @ApiOperation({ summary: 'List the asset-type library and temporary-size status' })
  listAssetTypes(@CurrentEditorActor() actor: EditorActor) {
    return this.service.listAssetTypes(actor);
  }

  @Post('types')
  @ApiOperation({ summary: 'Create an asset type with config.edit permission' })
  createAssetType(@Body() body: AssetTypeInput, @CurrentEditorActor() actor: EditorActor) {
    return this.service.createAssetType(body, actor);
  }

  @Patch('types/:id')
  @ApiOperation({ summary: 'Update an asset type with config.edit permission' })
  updateAssetType(@Param('id') id: string, @Body() body: Partial<AssetTypeInput>, @CurrentEditorActor() actor: EditorActor) {
    return this.service.updateAssetType(id, body, actor);
  }

  @Delete('types/:id')
  @ApiOperation({ summary: 'Delete an unused asset type with config.edit permission' })
  deleteAssetType(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) {
    return this.service.deleteAssetType(id, actor);
  }
}

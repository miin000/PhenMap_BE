import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentEditorActor, EditorAuthGuard, type EditorActor } from './editor-auth.guard.js';
import { RoomManagementService, type RoomTypeInput } from './room-management.service.js';

@ApiTags('Room Types')
@ApiBearerAuth()
@Controller('editor/room-types')
@UseGuards(EditorAuthGuard)
export class RoomTypeController {
  constructor(private readonly service: RoomManagementService) {}

  @Get()
  @ApiOperation({ summary: 'List room type rules available to the Floor Editor' })
  list(@CurrentEditorActor() actor: EditorActor) { return this.service.listRoomTypes(actor); }

  @Post()
  @ApiOperation({ summary: 'Create a room type with config.edit permission' })
  create(@Body() body: RoomTypeInput, @CurrentEditorActor() actor: EditorActor) { return this.service.createRoomType(body, actor); }

  @Patch(':id')
  @ApiOperation({ summary: 'Update room type color and layout validation rules' })
  update(@Param('id') id: string, @Body() body: Partial<RoomTypeInput>, @CurrentEditorActor() actor: EditorActor) {
    return this.service.updateRoomType(id, body, actor);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an unused room type' })
  remove(@Param('id') id: string, @CurrentEditorActor() actor: EditorActor) { return this.service.deleteRoomType(id, actor); }
}

@ApiTags('Room Details')
@Controller('v1')
export class RoomDetailController {
  constructor(private readonly service: RoomManagementService) {}

  @Get('rooms/:roomId')
  @ApiOperation({ summary: 'Get one active room and its adjacency group details' })
  getRoom(@Param('roomId') roomId: string) { return this.service.getRoom(roomId); }
}

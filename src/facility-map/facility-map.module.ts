import { Module } from '@nestjs/common';
import { FACILITY_DB, createFacilityPool } from './database.js';
import { FacilityMapController } from './facility-map.controller.js';
import { FacilityMapService } from './facility-map.service.js';
import { FacilityEditorController } from './facility-editor.controller.js';
import { EditorAuthGuard } from './editor-auth.guard.js';
import { FacilityEditorService } from './facility-editor.service.js';
import { MapConfigAliasController } from './map-config-alias.controller.js';
import { RoomImportController } from './room-import.controller.js';
import { RoomImportService } from './room-import.service.js';
import { FloorLayoutController } from './floor-layout.controller.js';
import { FloorLayoutService } from './floor-layout.service.js';
import { RoomTypeController, RoomDetailController } from './room-management.controller.js';
import { RoomManagementService } from './room-management.service.js';
import { AssetManagementController } from './asset-management.controller.js';
import { AssetManagementService } from './asset-management.service.js';

@Module({
  controllers: [FacilityMapController, FacilityEditorController, MapConfigAliasController, RoomImportController, FloorLayoutController, RoomTypeController, RoomDetailController, AssetManagementController],
  providers: [
    FacilityMapService,
    FacilityEditorService,
    RoomImportService,
    FloorLayoutService,
    RoomManagementService,
    AssetManagementService,
    EditorAuthGuard,
    { provide: FACILITY_DB, useFactory: createFacilityPool },
  ],
})
export class FacilityMapModule {}

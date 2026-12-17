import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { FacilityMapService } from './facility-map.service.js';

@ApiTags('Facility Map')
@Controller()
export class MapConfigAliasController {
  constructor(private readonly service: FacilityMapService) {}

  @Get('map/config')
  @ApiOperation({ summary: 'Map configuration alias for the WebGIS client' })
  getMapConfig() {
    return this.service.getMapConfig();
  }
}

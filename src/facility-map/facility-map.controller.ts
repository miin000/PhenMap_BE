import { Controller, Get, Header, Param, Query, StreamableFile } from '@nestjs/common';
import { ApiBadRequestResponse, ApiExtraModels, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProperty, ApiQuery, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { FacilityMapService } from './facility-map.service.js';

class GeoJsonFeatureDto {
  @ApiProperty({ enum: ['Feature'] }) type!: 'Feature';
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: 'object', nullable: true, additionalProperties: true }) geometry!: Record<string, unknown> | null;
  @ApiProperty({ type: 'object', additionalProperties: true }) properties!: Record<string, unknown>;
}

class FeatureCollectionPageDto {
  @ApiProperty({ enum: ['FeatureCollection'] }) type!: 'FeatureCollection';
  @ApiProperty({ type: [GeoJsonFeatureDto] }) features!: GeoJsonFeatureDto[];
  @ApiProperty({ type: 'object', properties: { limit: { type: 'integer' }, total: { type: 'integer' }, next_cursor: { type: 'string', nullable: true } } })
  pagination!: { limit: number; total: number; next_cursor: string | null };
}

@ApiTags('Facility Map v1')
@ApiExtraModels(GeoJsonFeatureDto, FeatureCollectionPageDto)
@Controller('v1')
export class FacilityMapController {
  constructor(private readonly service: FacilityMapService) {}

  @Get('map/meta')
  @ApiOperation({ summary: 'Metadata and extent of the active published map dataset' })
  @ApiOkResponse({ schema: { type: 'object', required: ['dataset_version', 'published_at', 'campus', 'defaults'], properties: {
    dataset_version: { type: 'string', format: 'uuid' }, published_at: { type: 'string', format: 'date-time' },
    campus: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, bounds: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }, center: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } } },
    defaults: { type: 'object', properties: { zoom: { type: 'number' }, pitch: { type: 'number' } } },
  } } })
  getMeta() { return this.service.getMeta(); }

  @Get('map/config')
  @ApiOperation({ summary: 'Versioned map tile templates and published 2.5D raster views' })
  @ApiOkResponse({ schema: { type: 'object', required: ['dataset_version', 'tiles', 'tileset25d'], properties: {
    dataset_version: { type: 'string', format: 'uuid' },
    tiles: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
    tileset25d: { type: 'array', items: { type: 'object', required: ['azimuth_deg', 'elevation_deg', 'resolution_m', 'minzoom', 'maxzoom', 'tile_url'], properties: {
      azimuth_deg: { type: 'integer', minimum: 0, maximum: 359 }, elevation_deg: { type: 'integer', minimum: 1, maximum: 89 },
      resolution_m: { type: 'number', minimum: 0, exclusiveMinimum: true }, minzoom: { type: 'integer' }, maxzoom: { type: 'integer' },
      bounds: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }, tile_url: { type: 'string' },
    } } },
  } } })
  getMapConfig() { return this.service.getMapConfig(); }

  @Get('tiles/:layer/:datasetVersion/:z/:x/:y.pbf')
  @ApiOperation({ summary: 'Get a public, version-pinned PostGIS vector tile' })
  @ApiParam({ name: 'layer', enum: ['buildings', 'floors', 'spaces', 'parking_lots', 'gates', 'rooms'] })
  @ApiParam({ name: 'datasetVersion', format: 'uuid' })
  @ApiParam({ name: 'z', schema: { type: 'integer', minimum: 0, maximum: 22 } })
  @ApiParam({ name: 'x', schema: { type: 'integer', minimum: 0 } })
  @ApiParam({ name: 'y', schema: { type: 'integer', minimum: 0 } })
  @ApiBadRequestResponse({ description: 'Invalid tile coordinates or dataset UUID.' })
  @ApiNotFoundResponse({ description: 'Layer or dataset version is not public.' })
  @ApiOkResponse({ description: 'Mapbox Vector Tile protobuf.', content: {
    'application/vnd.mapbox-vector-tile': { schema: { type: 'string', format: 'binary' } },
  } })
  @Header('Content-Type', 'application/vnd.mapbox-vector-tile')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  async getVectorTile(
    @Param('layer') layer: string,
    @Param('datasetVersion') datasetVersion: string,
    @Param('z') z: string,
    @Param('x') x: string,
    @Param('y') y: string,
  ) {
    return new StreamableFile(await this.service.getVersionedTile(layer, datasetVersion, z, x, y), {
      type: 'application/vnd.mapbox-vector-tile',
    });
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness check for the published facility dataset' })
  @ApiOkResponse({ schema: { type: 'object', required: ['status', 'dataset_published'], properties: {
    status: { type: 'string', enum: ['ready'] }, dataset_published: { type: 'boolean' },
    dataset_version: { type: 'string', format: 'uuid' }, recovered_from_cold_start: { type: 'boolean' },
  } } })
  getReadiness() { return this.service.getReadiness(); }

  @Get('map/layers')
  @ApiOperation({ summary: 'Layer counts and Martin vector-tile templates' })
  @ApiOkResponse({ schema: { type: 'array', items: { type: 'object', required: ['id', 'label', 'geometry_type', 'feature_count', 'is_synthetic', 'tile_url'], properties: {
    id: { type: 'string' }, label: { type: 'string' }, geometry_type: { type: 'string' }, feature_count: { type: 'integer' },
    is_synthetic: { type: 'boolean' }, min_floor: { type: 'integer' }, max_floor: { type: 'integer' }, tile_url: { type: ['string', 'null'] },
  } } } })
  getLayers() { return this.service.getLayers(); }

  @Get('buildings')
  @ApiOperation({ summary: 'Search and page building GeoJSON features' })
  @ApiOkResponse({ schema: { $ref: getSchemaPath(FeatureCollectionPageDto) } })
  @ApiBadRequestResponse({ description: 'Invalid bbox, limit, or cursor.' })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'type', required: false })
  @ApiQuery({ name: 'bbox', required: false, description: 'WGS84 west,south,east,north' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false })
  getBuildings(@Query() query: Record<string, string | undefined>) { return this.service.getBuildings(query); }

  @Get('buildings/:buildingId/floors')
  @ApiOperation({ summary: 'List stable floors and space counts for a building' })
  @ApiOkResponse({ schema: { type: 'array', items: { type: 'object', properties: {
    id: { type: 'string', format: 'uuid' }, building_id: { type: 'string', format: 'uuid' }, floor_number: { type: 'integer' },
    elevation_m: { type: 'number' }, space_count: { type: 'integer' }, is_synthetic: { type: 'boolean' },
  } } } })
  @ApiBadRequestResponse({ description: 'buildingId is not a UUID.' })
  @ApiNotFoundResponse({ description: 'Building is not in the active dataset.' })
  @ApiParam({ name: 'buildingId', format: 'uuid' })
  getFloors(@Param('buildingId') id: string) { return this.service.getFloors(id); }

  @Get('facilities')
  @ApiOperation({ summary: 'Search spaces, parking lots, and gates as GeoJSON features' })
  @ApiOkResponse({ schema: { $ref: getSchemaPath(FeatureCollectionPageDto) } })
  @ApiBadRequestResponse({ description: 'Invalid filters, bbox, limit, or cursor.' })
  @ApiQuery({ name: 'type', required: false, enum: ['space', 'parking_lot', 'gate'] })
  @ApiQuery({ name: 'building_id', required: false, format: 'uuid' })
  @ApiQuery({ name: 'floor', required: false, type: Number })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'bbox', required: false, description: 'WGS84 west,south,east,north' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false })
  getFacilities(@Query() query: Record<string, string | undefined>) { return this.service.getFacilities(query); }

  @Get('facilities/:facilityId')
  @ApiOperation({ summary: 'Get one facility or building GeoJSON feature by stable ID' })
  @ApiOkResponse({ schema: { $ref: getSchemaPath(GeoJsonFeatureDto) } })
  @ApiBadRequestResponse({ description: 'facilityId is not a UUID.' })
  @ApiNotFoundResponse({ description: 'Feature is not in the active dataset.' })
  @ApiParam({ name: 'facilityId', format: 'uuid' })
  getFacility(@Param('facilityId') id: string) { return this.service.getFacility(id); }
}

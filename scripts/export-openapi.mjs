import { writeFile } from 'node:fs/promises';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from '../dist/app.module.js';
import { FacilityMapModule } from '../dist/facility-map/facility-map.module.js';
import { normalizeOpenApi31 } from '../dist/facility-map/openapi31.js';

const app = await NestFactory.create(AppModule, { logger: false });
app.setGlobalPrefix('api');
const config = new DocumentBuilder()
  .setTitle('PhenMap Facility API')
  .setDescription('Campus, building, floor, and facility map API.')
  .setVersion('1.0.0')
  .addServer('/api')
  .build();
const document = SwaggerModule.createDocument(app, config, {
  ignoreGlobalPrefix: true,
  include: [FacilityMapModule],
  deepScanRoutes: true,
});
Object.assign(document, normalizeOpenApi31(document));
document.openapi = '3.1.0';
await writeFile(new URL('../openapi.json', import.meta.url), `${JSON.stringify(document, null, 2)}\n`);
await app.close();

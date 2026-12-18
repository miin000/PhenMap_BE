import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { AppModule, ObserveInstrument } from './app.module.js';
import { ApiExceptionFilter } from './facility-map/api-errors.js';
import { FacilityMapModule } from './facility-map/facility-map.module.js';
import { normalizeOpenApi31 } from './facility-map/openapi31.js';
import { runWithCorrelationId } from './facility-map/request-context.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
  });
  app.setGlobalPrefix('api');
  app.use((request: { headers: Record<string, string | string[] | undefined>; correlationId?: string }, response: { setHeader(name: string, value: string): void }, next: () => void) => {
    const incoming = request.headers['x-correlation-id'];
    request.correlationId = typeof incoming === 'string' && incoming.length <= 128 ? incoming : randomUUID();
    response.setHeader('X-Correlation-Id', request.correlationId);
    runWithCorrelationId(request.correlationId, next);
  });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',').map((origin) => origin.trim()) ?? true,
  });
  const openApiConfig = new DocumentBuilder()
    .setTitle('PhenMap Facility API')
    .setDescription('Campus, building, floor, and facility map API.')
    .setVersion('1.0.0')
    .addServer('/api')
    .build();
  const openApi = SwaggerModule.createDocument(app, openApiConfig, {
    ignoreGlobalPrefix: true,
    include: [FacilityMapModule],
    deepScanRoutes: true,
  });
  Object.assign(openApi, normalizeOpenApi31(openApi));
  openApi.openapi = '3.1.0';
  SwaggerModule.setup('docs', app, openApi, { jsonDocumentUrl: 'v1/openapi.json', yamlDocumentUrl: 'v1/openapi.yaml' });
  await app.listen(process.env.PORT ?? 3001);
}
await bootstrap();

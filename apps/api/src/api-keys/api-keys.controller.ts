import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { Auth, type AuthContext } from '../auth/auth.ts';
import { ApiKeysService } from './api-keys.service.ts';

@Controller('v1/api-keys')
export class ApiKeysController {
  constructor(@Inject(ApiKeysService) private readonly keys: ApiKeysService) {}

  @Post()
  @HttpCode(201)
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.keys.create(auth, body);
  }

  @Get()
  list(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    return this.keys.list(auth, query);
  }

  @Delete(':id')
  revoke(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.keys.revoke(auth, id);
  }
}

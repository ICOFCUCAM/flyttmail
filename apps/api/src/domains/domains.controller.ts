import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { Auth, type AuthContext } from '../auth/auth.ts';
import { DomainsService } from './domains.service.ts';

@Controller('v1/domains')
export class DomainsController {
  constructor(@Inject(DomainsService) private readonly domains: DomainsService) {}

  @Post()
  @HttpCode(201)
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.domains.create(auth, body);
  }

  @Get()
  list(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    return this.domains.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.domains.get(auth, id);
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.domains.update(auth, id, body);
  }

  @Delete(':id')
  remove(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.domains.remove(auth, id);
  }

  @Post(':id/verify')
  @HttpCode(200)
  verify(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.domains.verify(auth, id);
  }
}

import { Controller, Get, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../common/decorators.js';

@ApiTags('geo')
@Controller('geo')
export class GeoController {
  /** Visitor country from Cloudflare's CF-IPCountry header (replaces the old ipinfo.io lookup). */
  @Public()
  @Get()
  current(@Req() req: Request) {
    const country = req.get('cf-ipcountry');
    return { country: country && /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null };
  }
}

import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators.js';
import { DASHBOARD_PAGE, DASHBOARD_SCRIPT, DASHBOARD_STYLES } from './dashboard-page.assets.js';

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

@ApiExcludeController()
@Public()
@SkipThrottle()
@Controller('dashboard')
export class DashboardPageController {
  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', PAGE_CSP)
  @Header('Cache-Control', 'no-store')
  page() {
    return DASHBOARD_PAGE;
  }

  @Get('styles.css')
  @Header('Content-Type', 'text/css; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=3600')
  styles() {
    return DASHBOARD_STYLES;
  }

  @Get('app.js')
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  script() {
    return DASHBOARD_SCRIPT;
  }
}

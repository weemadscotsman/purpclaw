import type { PurpClawDriver } from '../sdk/driver.js';

export class DriverRegistry {
  private drivers = new Map<string, PurpClawDriver>();

  register(driver: PurpClawDriver): void {
    if (this.drivers.has(driver.id)) throw new Error(`Duplicate driver id: ${driver.id}`);
    this.drivers.set(driver.id, driver);
  }

  list(application?: string): PurpClawDriver[] {
    const all = [...this.drivers.values()];
    return application ? all.filter(d => d.application === application) : all;
  }
}

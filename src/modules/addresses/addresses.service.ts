import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Address } from './address.entity.js';
import type { CreateAddressDto, UpdateAddressDto } from './address.dto.js';

const MAX_ADDRESSES = 20;

@Injectable()
export class AddressesService {
  constructor(@InjectRepository(Address) private readonly addresses: Repository<Address>) {}

  list(userId: string): Promise<Address[]> {
    return this.addresses.find({ where: { userId }, order: { isDefault: 'DESC', createdAt: 'DESC' } });
  }

  /** Always scoped by userId: a user can never read or modify another user's address (IDOR). */
  async get(userId: string, id: string): Promise<Address> {
    const address = await this.addresses.findOneBy({ id, userId });
    if (!address) throw new NotFoundException('Address not found');
    return address;
  }

  async create(userId: string, dto: CreateAddressDto): Promise<Address> {
    const count = await this.addresses.countBy({ userId });
    if (count >= MAX_ADDRESSES) throw new BadRequestException(`You can save up to ${MAX_ADDRESSES} addresses`);

    return this.addresses.manager.transaction(async (manager) => {
      const isDefault = dto.isDefault ?? count === 0;
      if (isDefault) await manager.update(Address, { userId }, { isDefault: false });
      return manager.save(manager.create(Address, { ...dto, userId, isDefault, country: dto.country ?? 'IN' }));
    });
  }

  async update(userId: string, id: string, dto: UpdateAddressDto): Promise<Address> {
    await this.get(userId, id);
    await this.addresses.manager.transaction(async (manager) => {
      if (dto.isDefault) await manager.update(Address, { userId }, { isDefault: false });
      await manager.update(Address, { id, userId }, dto);
    });
    return this.get(userId, id);
  }

  async remove(userId: string, id: string): Promise<void> {
    const address = await this.get(userId, id);
    await this.addresses.delete({ id, userId });
    if (address.isDefault) {
      const next = await this.addresses.findOne({ where: { userId }, order: { createdAt: 'DESC' } });
      if (next) await this.addresses.update(next.id, { isDefault: true });
    }
  }
}

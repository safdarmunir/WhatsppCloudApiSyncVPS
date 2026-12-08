import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { ContactsController } from './contacts.controller';
import { ContactsService } from './contacts.service';
import { ContactImportService } from './contact-import.service';
import { GroupsController } from './groups.controller';
import { GroupsService } from './groups.service';

@Module({
  imports: [AuthModule, EntitlementsModule],
  controllers: [ContactsController, GroupsController],
  providers: [ContactsService, ContactImportService, GroupsService],
  exports: [ContactsService, GroupsService],
})
export class ContactsModule {}

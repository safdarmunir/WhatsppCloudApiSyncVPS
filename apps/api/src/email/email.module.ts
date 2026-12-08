import { Module } from '@nestjs/common';
import { loadEnv } from '../env';
import { EMAIL_PROVIDER } from './email-provider';
import { ManualEmailProvider } from './manual-email-provider';
import { SmtpEmailProvider } from './smtp-email-provider';

@Module({
  providers: [
    {
      provide: EMAIL_PROVIDER,
      useFactory: () => {
        const env = loadEnv();
        return env.EMAIL_VERIFICATION_MODE === 'smtp' ? new SmtpEmailProvider() : new ManualEmailProvider();
      },
    },
  ],
  exports: [EMAIL_PROVIDER],
})
export class EmailModule {}

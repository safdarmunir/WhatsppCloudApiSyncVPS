import { redirect } from 'next/navigation';
import { getCurrentSession } from '@/lib/server-api';
import { SignupForm } from './signup-form';

export default async function SignupPage() {
  const session = await getCurrentSession();
  if (session) {
    redirect('/dashboard');
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/40 px-4 py-10">
      <SignupForm />
    </div>
  );
}

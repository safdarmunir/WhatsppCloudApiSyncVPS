import { redirect } from 'next/navigation';
import { getCurrentSession } from '@/lib/server-api';
import { LoginForm } from './login-form';

export default async function LoginPage() {
  const session = await getCurrentSession();
  if (session) {
    redirect('/dashboard');
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/40 px-4">
      <LoginForm />
    </div>
  );
}

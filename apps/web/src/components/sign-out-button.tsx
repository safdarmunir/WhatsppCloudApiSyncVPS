'use client';

import { useRouter } from 'next/navigation';

export function SignOutButton() {
  const router = useRouter();

  async function handleLogout() {
    await fetch('/api/backend/auth/logout', { method: 'POST' });
    router.replace('/login');
    router.refresh();
  }

  return (
    <button
      type="button"
      onClick={handleLogout}
      className="font-medium text-foreground underline underline-offset-4"
    >
      Sign out
    </button>
  );
}

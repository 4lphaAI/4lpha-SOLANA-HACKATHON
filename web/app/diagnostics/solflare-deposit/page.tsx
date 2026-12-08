import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import DepositCapture from './DepositCapture';

export default async function DepositCapturePage() {
  if (process.env.NODE_ENV !== 'development' || (await headers()).get('host') !== 'localhost:3443') notFound();
  return <DepositCapture />;
}

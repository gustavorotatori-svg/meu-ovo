import { doc, getDoc } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import { db } from '../lib/firebase';

// Ovos de Ouro (platform_loyalty) — pontos NAO sao setados pelo cliente.
// Concessao/resgate sao server-side (Admin SDK):
//   - Concessao: POST /api/orders acumula `platform_loyalty` no `db.runTransaction`
//     (base = orderDoc.total calculado no servidor; POINTS_PER_REAL=1; idempotente por orderId).
//   - Resgate:   POST /api/platform-loyalty/redeem (requireAuth + `db.runTransaction` + saldo).
// Regra Firestore `platform_loyalty` allow create,update,delete: if false.

const POINTS_PER_REAL = 1;
const REDEMPTION_RATE = 20;

export interface PlatformPointsProfile {
  userId: string;
  totalPoints: number;
  lifetimePoints: number;
  pointsHistory: { amount: number; type: 'earn' | 'redeem'; description: string; createdAt: string }[];
  updatedAt: string;
}

export async function getPlatformPoints(userId: string): Promise<PlatformPointsProfile> {
  try {
    const snap = await getDoc(doc(db, 'platform_loyalty', userId));
    if (snap.exists()) return snap.data() as PlatformPointsProfile;
  } catch { }
  return { userId, totalPoints: 0, lifetimePoints: 0, pointsHistory: [], updatedAt: new Date().toISOString() };
}

/**
 * Resgate de Ovos de Ouro — server-side. Nao grava no Firestore do cliente.
 * `pointsToRedeem` e so um pedido; o servidor verifica saldo e debita atomicamente.
 */
export async function redeemPlatformPoints(userId: string, pointsToRedeem: number) {
  if (pointsToRedeem < 100) return null;

  const token = await getAuth().currentUser?.getIdToken();
  if (!token) return null;

  try {
    const res = await fetch('/api/platform-loyalty/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ pointsToRedeem }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data ? { discountCents: data.discount, pointsUsed: data.pointsUsed } : null;
  } catch {
    return null;
  }
}

export function pointsToDiscount(points: number) {
  return Math.floor(points / REDEMPTION_RATE);
}

// POINTS_PER_REAL re-exportado para compatibilidade; concessao e feita no servidor.
export const POINTS_PER_REAL_RATE = POINTS_PER_REAL;

/** `/` has one owner: the Sim control screen. */
import { redirect } from 'next/navigation'

export default function Page(): never {
  redirect('/sims')
}

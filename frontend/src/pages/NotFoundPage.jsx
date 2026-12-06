import { MapPinOff } from 'lucide-react'
import { Button, EmptyState } from '../components/ui'

export default function NotFoundPage() {
  return (
    <div className="panel mx-auto mt-10 max-w-xl">
      <EmptyState
        icon={MapPinOff}
        title="This road doesn't exist"
        action={<Button variant="primary" to="/">Back to dashboard</Button>}
      >
        The page you opened is not part of the control centre. Check the address or use the navigation.
      </EmptyState>
    </div>
  )
}

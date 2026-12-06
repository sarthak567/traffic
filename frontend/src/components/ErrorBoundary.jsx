import { Component } from 'react'
import { ErrorNotice, Button } from './ui'

/** Keeps one broken page from blanking the whole app. Resets when resetKey changes. */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidUpdate(prev) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null })
  }

  componentDidCatch(error, info) {
    console.error('Page crashed:', error, info?.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto max-w-2xl py-10">
          <ErrorNotice
            title="This page hit an unexpected error"
            error={this.state.error?.message || String(this.state.error)}
          />
          <div className="mt-4 flex gap-2">
            <Button variant="secondary" onClick={() => this.setState({ error: null })}>
              Try again
            </Button>
            <Button variant="ghost" to="/">
              Go to dashboard
            </Button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

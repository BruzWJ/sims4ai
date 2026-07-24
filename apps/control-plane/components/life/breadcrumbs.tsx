/**
 * The Sims → household → Sim → turn trail, shared by every page on the life surface. Links render
 * as plain anchors: breadcrumb navigation is coarse and does not need client-side transitions.
 */
import { Fragment } from 'react'

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '../ui/breadcrumb'

export interface Crumb {
  label: string
  /** Omitted for the final, current crumb (rendered as plain text, not a link). */
  href?: string
}

export function LifeBreadcrumbs({ trail }: { trail: Crumb[] }) {
  return (
    <Breadcrumb>
      <BreadcrumbList>
        {trail.map((crumb, i) => {
          const last = i === trail.length - 1
          return (
            <Fragment key={i}>
              <BreadcrumbItem>
                {last || crumb.href === undefined ? (
                  <BreadcrumbPage>{crumb.label}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink href={crumb.href}>{crumb.label}</BreadcrumbLink>
                )}
              </BreadcrumbItem>
              {!last && <BreadcrumbSeparator />}
            </Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

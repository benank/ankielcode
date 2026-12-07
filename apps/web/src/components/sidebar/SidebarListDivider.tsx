export function SidebarListDivider({ testId }: { testId: string }) {
  return (
    <li aria-hidden data-testid={testId} className="mx-2.5 my-1.5 list-none">
      <hr className="h-px border-0 bg-sidebar-border/60" />
    </li>
  );
}

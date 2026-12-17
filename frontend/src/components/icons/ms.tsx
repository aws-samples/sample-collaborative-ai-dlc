// Source: SVG Repo, social-microsoft-svgrepo-com.svg.
// Keep a two-unit outer border and a four-unit gap between the squares.

export const MsIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    aria-label="Microsoft"
    className={className}
    viewBox="17 17 42 42"
    xmlns="http://www.w3.org/2000/svg"
    fill="currentColor"
  >
    <path d="M19 19H36V36H19Z M57 19V36H40V19Z M57 57H40V40H57Z M19 57V40H36V57Z" />
  </svg>
);

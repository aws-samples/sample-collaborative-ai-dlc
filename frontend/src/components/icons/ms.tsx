// Source: SVG Repo, social-microsoft-svgrepo-com.svg.
// Crop the supplied view box to the four squares to remove the empty border.

export const MsIcon = ({ className }: { className?: string }) => (
  <svg
    role="img"
    aria-label="Microsoft"
    className={className}
    viewBox="19 19 38 38"
    xmlns="http://www.w3.org/2000/svg"
    fill="currentColor"
  >
    <path d="M19 19H37V37H19Z M57 19V37H39V19Z M57 57H39V39H57Z M19 57V39H37V57Z" />
  </svg>
);

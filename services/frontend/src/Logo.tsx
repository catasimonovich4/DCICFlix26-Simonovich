import type { CSSProperties } from 'react';
import fullLogo from './assets/logo-full-dark-bg.svg';
import iconLogo from './assets/logo-icon-light.svg';

const NAME = 'DCIC-Flix26';

// Centers of the five circuit nodes in logo-icon*.svg (viewBox 0 0 512 512): the holes of the path.
const NODES: [number, number][] = [
  [48, 331.5],
  [250.5, 440.5],
  [355.5, 437],
  [398.5, 371.5],
  [426, 278.5],
];

interface LogoProps {
  variant: 'full' | 'icon';
  /** Icon only: light sweeping up the feather and pulsing nodes, for loading states. */
  animated?: boolean;
  className?: string;
  /** Empty when a nearby text already names the brand. */
  alt?: string;
}

/** The brand mark for dark backgrounds; the text of the full logo is already outlined in the SVG. */
export function Logo({ variant, animated = false, className = '', alt = NAME }: LogoProps) {
  if (variant === 'icon' && animated) {
    return (
      <span
        className={`logo-anim ${className}`}
        style={{ '--logo-mask': `url(${iconLogo})` } as CSSProperties}
        role={alt ? 'img' : undefined}
        aria-label={alt || undefined}
        aria-hidden={alt ? undefined : true}
      >
        <span className="logo-anim__shape" />
        <span className="logo-anim__shape logo-anim__sheen" />
        <svg className="logo-anim__nodes" viewBox="0 0 512 512" aria-hidden="true">
          {NODES.map(([cx, cy], index) => (
            <circle key={index} cx={cx} cy={cy} r="9" style={{ animationDelay: `${index * 0.24}s` }} />
          ))}
        </svg>
      </span>
    );
  }
  return (
    <img
      className={`logo logo--${variant} ${className}`}
      src={variant === 'full' ? fullLogo : iconLogo}
      alt={alt}
      draggable={false}
    />
  );
}

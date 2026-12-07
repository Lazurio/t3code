// Official Lazurio app symbol used in source-control app sign-in notices and settings.
import appIconUrl from "../lazurio/brand/icon-192x192.png";

export function T3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}

// A CSS module's class names are keys on the stylesheet, and only the stylesheet knows them.
declare module '*.module.css' {
  const styles: Record<string, string>;
  export default styles;
}

import { SITE_COPY } from './data/siteCopy';
import { Editable } from './editor/Editable';
import { FiguringEditorProvider } from './editor/EditorContext';

export function App() {
  return (
    <FiguringEditorProvider apiBase="/api/figuring" copyTree={SITE_COPY}>
      <main style={{ maxWidth: 760, margin: '80px auto', padding: '0 24px' }}>
        <Editable id="en.heroTitle" as="h1" />
        <Editable id="en.heroSubtitle" as="p" />
      </main>
    </FiguringEditorProvider>
  );
}

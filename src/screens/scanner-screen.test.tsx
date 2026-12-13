import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as expoCamera from 'expo-camera';
import { useCameraPermissions } from 'expo-camera';
import { launchImageLibraryAsync } from 'expo-image-picker';

import { messagesFor } from '@/core/i18n';
import { settingsStore } from '@/infra/settings/use-settings-store';
import { ScannerScreen } from '@/screens/scanner';

describe('ScannerScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    settingsStore.setState({ theme: 'light', englishEnabled: false });
  });

  it('renders camera viewfinder, reticle guide, and only Doświetl button in top HUD', async () => {
    await render(<ScannerScreen />);

    expect(screen.getByTestId('scanner-screen')).toBeTruthy();
    expect(screen.getByTestId('camera-view')).toBeTruthy();
    expect(screen.getByTestId('reticle-guide-step-1')).toBeTruthy();

    // Sprawdź, czy górny HUD ma TYLKO przycisk Doświetl (brak sztucznej odznaki Ostrość OK)
    expect(screen.getByTestId('torch-toggle-button')).toBeTruthy();
    expect(screen.queryByText(/Ostrość/i)).toBeNull();
    expect(screen.getByText('Doświetl')).toBeTruthy();
  });

  it('toggles flashlight torch state on press', async () => {
    await render(<ScannerScreen />);

    const torchBtn = screen.getByTestId('torch-toggle-button');
    expect(screen.getByText('Doświetl')).toBeTruthy();

    await fireEvent.press(torchBtn);
    expect(screen.getByText('Wyłącz')).toBeTruthy();

    await fireEvent.press(torchBtn);
    expect(screen.getByText('Doświetl')).toBeTruthy();
  });

  it('renders 3-slot tray with initial empty slots and active step 1', async () => {
    await render(<ScannerScreen />);

    expect(screen.getByTestId('multi-shot-tray')).toBeTruthy();
    expect(screen.getByTestId('slot-0')).toBeTruthy();
    expect(screen.getByTestId('slot-1')).toBeTruthy();
    expect(screen.getByTestId('slot-2')).toBeTruthy();
    expect(screen.getByText('KROK 1/3')).toBeTruthy();
  });

  it('captures photo with shutter button and advances to next slot', async () => {
    await render(<ScannerScreen />);

    const shutter = screen.getByTestId('shutter-button');
    await fireEvent.press(shutter);

    // Po zrobieniu zdjęcia pierwszego kroku, licznik pokazuje 1/3 i krok 2
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(screen.getByText('KROK 2/3')).toBeTruthy();
    expect(screen.getByTestId('reticle-guide-step-2')).toBeTruthy();
  });

  it('prevents double-tap race conditions during photo capture', async () => {
    let resolveCapture: (value: { uri: string }) => void = () => {};
    const slowCapturePromise = new Promise<{ uri: string }>((resolve) => {
      resolveCapture = resolve;
    });

    const cameraMock = (expoCamera as unknown as { __mockTakePictureAsync: jest.Mock })
      .__mockTakePictureAsync;
    cameraMock.mockImplementation(() => slowCapturePromise);

    await render(<ScannerScreen />);
    const shutter = screen.getByTestId('shutter-button');

    // First press initiates capture
    await act(async () => {
      fireEvent.press(shutter);
    });
    // Second rapid press while still capturing
    await act(async () => {
      fireEvent.press(shutter);
    });

    // Camera hardware should only receive ONE capture command
    expect(cameraMock).toHaveBeenCalledTimes(1);

    // Resolve capture
    await act(async () => {
      resolveCapture({ uri: 'file://slow-photo.jpg' });
      await slowCapturePromise;
    });

    // Restore standard mock
    cameraMock.mockImplementation(async () => ({
      uri: 'file://mock-photo.jpg',
    }));
  });

  it('picks image from gallery into active slot and advances', async () => {
    await render(<ScannerScreen />);

    const galleryBtn = screen.getByTestId('gallery-button');
    await fireEvent.press(galleryBtn);

    expect(launchImageLibraryAsync).toHaveBeenCalled();
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(screen.getByText('KROK 2/3')).toBeTruthy();
  });

  it('allows clearing an individual slot and resetting all slots', async () => {
    await render(<ScannerScreen />);

    // Zrób zdjęcie do slotu 0
    await fireEvent.press(screen.getByTestId('shutter-button'));
    expect(screen.getByText('1/3')).toBeTruthy();
    const clearBtn0 = screen.getByTestId('clear-slot-0');
    expect(clearBtn0).toBeTruthy();
    expect(clearBtn0.props.hitSlop).toBe(14);

    // Wyczyść slot 0
    await fireEvent.press(clearBtn0);
    expect(screen.queryByTestId('clear-slot-0')).toBeNull();
    expect(screen.getByText('0/3')).toBeTruthy();
    expect(screen.getByText('KROK 1/3')).toBeTruthy();

    // Zrób zdjęcie i użyj przycisku Wyczyść wszystko
    await fireEvent.press(screen.getByTestId('shutter-button'));
    expect(screen.getByTestId('reset-slots-button')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('reset-slots-button'));
    expect(screen.getByText('0/3')).toBeTruthy();
  });

  it('analyze button is disabled when no photos and enabled with photo', async () => {
    await render(<ScannerScreen />);

    const analyzeBtn = screen.getByTestId('analyze-button');
    expect(analyzeBtn.props.accessibilityState?.disabled).toBe(true);

    // Zrób zdjęcie
    await fireEvent.press(screen.getByTestId('shutter-button'));
    expect(analyzeBtn.props.accessibilityState?.disabled).toBe(false);
  });

  it('tells the forager that recognition is unavailable and invents no species', async () => {
    await render(<ScannerScreen />);

    await fireEvent.press(screen.getByTestId('shutter-button'));
    await fireEvent.press(screen.getByTestId('analyze-button'));

    expect(screen.getByTestId('triage-modal')).toBeTruthy();
    expect(screen.getByTestId('recognition-unavailable')).toBeTruthy();
    expect(screen.getByText(messagesFor(false).scanner.unavailable)).toBeTruthy();
    expect(screen.getByText(messagesFor(false).scanner.triageTitle)).toBeTruthy();

    expect(screen.queryByText('Macrolepiota procera')).toBeNull();
    expect(screen.queryByText('Czubajka kania')).toBeNull();
    expect(screen.queryByText(/96%/)).toBeNull();
    expect(screen.queryByText(/% zgodności/)).toBeNull();
    expect(screen.queryByText('Jadalny')).toBeNull();
    expect(screen.queryByTestId('candidate-card')).toBeNull();
    expect(screen.queryByTestId('deadly-risk-banner')).toBeNull();
    expect(screen.queryByText('Śmiertelne niebezpieczeństwo!')).toBeNull();
  });

  it('resets scanner when scan again button is pressed in triage modal', async () => {
    await render(<ScannerScreen />);

    await fireEvent.press(screen.getByTestId('shutter-button'));
    await fireEvent.press(screen.getByTestId('analyze-button'));

    const scanAgainBtn = screen.getByTestId('scan-again-button');
    await fireEvent.press(scanAgainBtn);
    expect(screen.getByText('0/3')).toBeTruthy();
  });

  it('shows permission request view with gallery fallback when permission is not granted', async () => {
    const requestPermissionMock = jest.fn();
    (useCameraPermissions as jest.Mock).mockReturnValueOnce([
      { granted: false, canAskAgain: true, status: 'denied' },
      requestPermissionMock,
    ]);

    await render(<ScannerScreen />);

    expect(screen.getByText('Wymagany dostęp do aparatu')).toBeTruthy();
    const grantBtn = screen.getByText('Zezwól na aparat');
    await fireEvent.press(grantBtn);
    expect(requestPermissionMock).toHaveBeenCalled();

    const galleryFallbackBtn = screen.getByText('Wybierz zdjęcie z galerii');
    await fireEvent.press(galleryFallbackBtn);
    expect(launchImageLibraryAsync).toHaveBeenCalled();
  });

  it('renders all messages in English when englishEnabled is set', async () => {
    settingsStore.setState({ englishEnabled: true });

    await render(<ScannerScreen />);

    expect(screen.getByText('Flashlight')).toBeTruthy();
    expect(screen.getByText('Gallery')).toBeTruthy();
    expect(screen.getByText('STEP 1/3')).toBeTruthy();
    expect(screen.getByText('Diagnostic angles (3 shots)')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('shutter-button'));
    await fireEvent.press(screen.getByTestId('analyze-button'));

    expect(screen.getByText(messagesFor(true).scanner.triageTitle)).toBeTruthy();
    expect(screen.getByText(messagesFor(true).scanner.unavailable)).toBeTruthy();
    expect(screen.queryByText('Parasol mushroom')).toBeNull();
    expect(screen.queryByText('Macrolepiota procera')).toBeNull();
    expect(screen.queryByText(/96%/)).toBeNull();
    expect(screen.queryByText('Deadly danger!')).toBeNull();
  });
});

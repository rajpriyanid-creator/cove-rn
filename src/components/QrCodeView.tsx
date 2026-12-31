import React, { useEffect, useRef } from 'react';
import QRCode from 'qrcode';

interface QrCodeViewProps {
  value: string;
  size?: number;
  label?: string;
}

export const QrCodeView: React.FC<QrCodeViewProps> = ({ value, size = 180, label }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!canvasRef.current || !value) return;
    QRCode.toCanvas(canvasRef.current, value, {
      width: size,
      margin: 2,
      color: {
        dark: '#080808',
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    }).catch(() => undefined);
  }, [value, size]);

  return (
    <div className="inline-flex flex-col items-center rounded-md bg-white p-3 shadow-sm ring-1 ring-neutral-800">
      <canvas
        ref={canvasRef}
        width={size}
        height={size}
        aria-label={label || 'QR code'}
        className="block rounded-lg"
      />
    </div>
  );
};

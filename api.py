from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
import ccxt
import asyncio

app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=["*"])

config = {'enableRateLimit': True, 'timeout': 5000}
ex_bingx = ccxt.bingx(config)
ex_mexc = ccxt.mexc(config)

def calc_spr(buy, sell):
    return ((sell / buy) - 1) * 100

@app.get("/arbitragem/{moeda}")
async def get_spreads(moeda: str):
    moeda = moeda.upper()
    par_spot = f"{moeda}/USDT"
    par_fut = f"{moeda}/USDT:USDT"

    # Tentamos a conexão
    try:
        # Verificamos a BingX
        try:
            t_bn_s = await asyncio.to_thread(ex_bingx.fetch_ticker, par_spot)
            t_bn_f = await asyncio.to_thread(ex_bingx.fetch_ticker, par_fut)
        except ccxt.BadSymbol:
            raise HTTPException(status_code=404, detail=f"Moeda {moeda} não encontrada na BINGX.")
        except Exception:
            raise HTTPException(status_code=502, detail="Falha de conexão com a BINGX.")

        # Verificamos a MEXC
        try:
            t_mx_s = await asyncio.to_thread(ex_mexc.fetch_ticker, par_spot)
            t_mx_f = await asyncio.to_thread(ex_mexc.fetch_ticker, par_fut)
        except ccxt.BadSymbol:
            raise HTTPException(status_code=404, detail=f"Moeda {moeda} não encontrada na MEXC.")
        except Exception:
            raise HTTPException(status_code=502, detail="Falha de conexão com a MEXC.")

        return {
            "moeda": moeda,
            "spot_short": {
                "op_a": {"ent": calc_spr(t_bn_s['ask'], t_mx_f['bid']), "sai": calc_spr(t_mx_f['ask'], t_bn_s['bid'])},
                "op_b": {"ent": calc_spr(t_mx_s['ask'], t_bn_f['bid']), "sai": calc_spr(t_bn_f['ask'], t_mx_s['bid'])}
            },
            "long_short_fut": {
                "op_a": {"ent": calc_spr(t_bn_f['ask'], t_mx_f['bid']), "sai": calc_spr(t_mx_f['ask'], t_bn_f['bid'])},
                "op_b": {"ent": calc_spr(t_mx_f['ask'], t_bn_f['bid']), "sai": calc_spr(t_bn_f['ask'], t_mx_f['bid'])}
            }
        }
    except HTTPException as e:
        raise e
    except Exception as e:
        raise HTTPException(status_code=500, detail="Erro interno no servidor @MLINX.")
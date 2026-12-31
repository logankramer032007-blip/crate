// Measures one recording away from the page. The page ends this worker to cancel.
import {analyzePCM, downmix} from '../audio/pcm.mjs'
import {describePCM} from '../audio/descriptors.mjs'

self.onmessage = async ({data:{channels, rate}}) => {
  try {
    const samples = downmix(channels)
    const analysis = await analyzePCM(samples, rate, {onProgress:n => self.postMessage({progress:n*0.5})})
    const descriptors = await describePCM(samples, rate)
    self.postMessage({result:{...analysis, descriptors}})
  } catch (error) {
    self.postMessage({error:error.message, silent:error instanceof RangeError})
  }
}
